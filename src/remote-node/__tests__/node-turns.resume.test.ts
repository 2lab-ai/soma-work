/**
 * RN-10b (#1676, A52) — a node turn's powers across a short drop of its connection, through the services' node-turn
 * port (the real hub, routes, LLM proxy, git credentials) and a 0.6.0 node whose data end is the real turn link:
 *
 * - an LLM request in flight when the connections drop is neither retried nor failed: the upstream's answer, given while
 *   the node is away, reaches the node once after it re-attaches; the turn token keeps working through the window and
 *   nothing is aborted;
 * - past the window the turn fails with the fixed reason (the SDK's process errors with it), and the turn's powers end
 *   exactly once — the turn token, the in-flight request, the git token.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Frame, SpawnFrame } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  type HelloFrame,
} from '@soma/remote-node/control-frames';
import { toWireData } from '@soma/remote-node/frames';
import { createNodeAuthFrame, generateNodeKeyPair, type NodeKeyPair } from '@soma/remote-node/node-auth';
import { connectionLostReason, createTurnLink, decodeLinkMessage, type TurnLink } from '@soma/remote-node/turn-link';
import { webSocketMessageChannel } from '@soma/remote-node/websocket-channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import type { GitTokenAuthority } from '../git-credentials';
import { NODE_PROCESS_CONTROL_TIMEOUT_MS, type NodeTurns } from '../node-turns';

const SESSION = 'work:C1676:7.1';
const MODEL = 'claude-sonnet-4-5';
const WINDOW_MS = 1_500;
/** The main side's wait for a node's answer to its calls (60 s in production). */
const RPC_TIMEOUT_MS = 300;

let dataDir: string;
let main: RoutesServer;
let upstream: http.Server;
let upstreamUrl: string;
/** Requests the upstream got: answer one, or see whether the main side aborted it. */
let upstreamRequests: Array<{ aborted: boolean; res: http.ServerResponse }>;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-resume-turns-'));
  upstreamRequests = [];
  upstream = http.createServer((req, res) => {
    const record = { aborted: false, res };
    upstreamRequests.push(record);
    res.on('close', () => {
      if (!res.writableEnded) record.aborted = true;
    });
    req.resume();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  let n = 0;
  authority = {
    mint: vi.fn(async () => ({ token: `ghs_resume_token_${++n}_abcdefghijklmn`, expiresAt: Date.now() + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
  main = await startRoutesServer({
    dataDir,
    hub: { pingIntervalMs: 60_000, resumeWindowMs: WINDOW_MS },
    gitAuthority: authority,
    llmModels: () => [MODEL],
    onTurnCleared: () => undefined,
    nodeRpcTimeoutMs: RPC_TIMEOUT_MS,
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
  next<T extends ControlFrame['type']>(type: T, timeoutMs?: number): Promise<Extract<ControlFrame, { type: T }>>;
  send(frame: ControlFrame): void;
}

function wsUrl(p: string): string {
  return `${main.url.replace(/^http/, 'ws')}${p}`;
}

/** Log `nodeId` in over control as agent 0.6.0 (challenge → auth → hello → ping/pong). */
async function login(nodeId: string, keys: NodeKeyPair): Promise<Peer> {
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
    next(type, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs);
        const look = () => {
          while (read < frames.length) {
            const frame = frames[read++];
            if (frame.type === type) {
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
  peer.send(createNodeAuthFrame({ privateKey: keys.privateKey, nodeId, nonce: challenge.nonce }));
  const hello: HelloFrame = {
    type: 'hello',
    agentVersion: '0.6.0',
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

/** Dial a data connection and put `link` on it from the start (the main side speaks first). */
async function dial(channelId: string, token: string, link: TurnLink): Promise<WebSocket> {
  const socket = new WebSocket(wsUrl(`/agent/channel/${channelId}`), { headers: { authorization: `Bearer ${token}` } });
  socket.on('error', () => undefined);
  link.attach(webSocketMessageChannel(socket, decodeLinkMessage));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return socket;
}

interface RunningTurn {
  readonly nodeId: string;
  readonly keys: NodeKeyPair;
  readonly peer: Peer;
  data: WebSocket;
  readonly link: TurnLink;
  readonly secret: string;
  readonly received: Frame[];
  readonly spawn: SpawnFrame;
  readonly binding: { nodeId: string; sessionKey: string; turnId: string };
  readonly errors: string[];
  readonly exits: unknown[];
}

/** A placed card's turn on a 0.6.0 node: spawn received, a git token given, one LLM request in flight. */
async function runningTurn(): Promise<RunningTurn> {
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
  const peer = await login(row.id, keys);
  const prepared = main.services.nodeTurns.prepare({
    sessionKey: SESSION,
    sessionOwner: 'U_OWNER',
    speaker: 'U_OWNER',
    placement: { nodeId: row.id, workDir: '/Users/test/soma-work/s1', repo: 'owner/repo' },
    mainEnv: { PATH: '/usr/bin:/bin', ANTHROPIC_BASE_URL: upstreamUrl, ANTHROPIC_API_KEY: 'owner-tenant-key-1676' },
    model: MODEL,
  });
  const child = prepared.factory({
    command: '/main/only/claude',
    args: ['--output-format', 'stream-json'],
    cwd: '/Users/test/soma-work/s1',
    env: prepared.env,
    signal: new AbortController().signal,
  });
  const errors: string[] = [];
  const exits: unknown[] = [];
  child.on('error', (error: Error) => errors.push(error.message));
  child.on('exit', (...args: unknown[]) => exits.push(args));
  const open = await peer.next('open-channel');
  expect(open.resume).toBeDefined();
  const link = createTurnLink({ windowMs: WINDOW_MS * 10 });
  const received: Frame[] = [];
  link.onFrame((frame) => received.push(frame));
  const data = await dial(open.channelId, open.token, link);
  const spawn = (await vi.waitFor(() => {
    const frame = received.find((f) => f.type === 'spawn');
    if (!frame) throw new Error('no spawn frame yet');
    return frame;
  })) as SpawnFrame;
  const binding = { nodeId: row.id, sessionKey: SESSION, turnId: spawn.turnId };
  await main.services.gitCredentials.issue(
    { ...binding, repo: 'owner/repo' },
    { protocol: 'https', host: 'github.com' },
  );
  link.send({
    ch: 'api',
    type: 'request',
    id: 1,
    method: 'POST',
    path: '/v1/messages',
    headers: { 'x-api-key': spawn.turnToken as string, 'content-type': 'application/json' },
  });
  link.send({ ch: 'api', type: 'body', id: 1, data: toWireData(Buffer.from(JSON.stringify({ model: MODEL }))) });
  link.send({ ch: 'api', type: 'end', id: 1 });
  await vi.waitFor(() => expect(upstreamRequests).toHaveLength(1));
  return {
    nodeId: row.id,
    keys,
    peer,
    data,
    link,
    secret: open.resume as string,
    received,
    spawn,
    binding,
    errors,
    exits,
  };
}

const tokenOpens = (turn: RunningTurn) => main.services.turnTokens.check(turn.spawn.turnToken, turn.binding).ok;
const apiFrames = (turn: RunningTurn) => turn.received.filter((f) => 'ch' in f && f.ch === 'api');

describe('RN-10b — a node turn’s powers across a connection drop', () => {
  it('an LLM request in flight across the drop: answered while the node is away, delivered once after it is back', async () => {
    const turn = await runningTurn();
    turn.peer.socket.terminate();
    turn.data.terminate();
    await vi.waitFor(() => expect(turn.link.state).toBe('detached'));
    // The upstream answers while the node is away: the main side keeps it for the node.
    const answer = upstreamRequests[0].res;
    answer.writeHead(200, { 'content-type': 'text/event-stream' });
    answer.end('event: message_stop\ndata: {}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(tokenOpens(turn)).toBe(true);
    expect(turn.exits).toEqual([]);
    expect(upstreamRequests[0].aborted).toBe(false);

    const back = await login(turn.nodeId, turn.keys);
    back.send({ type: 'resume-turn', ...{ sessionKey: SESSION, turnId: turn.spawn.turnId }, resume: turn.secret });
    const grant = await back.next('resume-channel');
    turn.data = await dial(grant.channelId, grant.token, turn.link);
    await vi.waitFor(() => expect(apiFrames(turn).some((f) => f.type === 'end')).toBe(true));
    const api = apiFrames(turn);
    expect(api.map((f) => f.type)).toEqual(['response', 'body', 'end']);
    expect(api.filter((f) => f.type === 'abort')).toEqual([]);
    expect(turn.errors).toEqual([]);
    expect(tokenOpens(turn)).toBe(true);
    expect(authority.revoke).not.toHaveBeenCalled();
  }, 60_000);

  it('past the window: the turn fails with the fixed reason, and its powers end exactly once', async () => {
    const turn = await runningTurn();
    const gitEnds = vi.spyOn(main.services.gitCredentials, 'revokeTurn');
    turn.peer.socket.terminate();
    turn.data.terminate();
    await new Promise((resolve) => setTimeout(resolve, WINDOW_MS / 2));
    // Inside the window nothing of the turn's powers ended.
    expect(tokenOpens(turn)).toBe(true);
    expect(authority.revoke).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(turn.exits).toHaveLength(1), { timeout: WINDOW_MS * 4 });
    expect(turn.errors.join('\n')).toContain(connectionLostReason(WINDOW_MS));
    expect(tokenOpens(turn)).toBe(false);
    await vi.waitFor(() => expect(upstreamRequests[0].aborted).toBe(true));
    await vi.waitFor(() => expect(authority.revoke).toHaveBeenCalledTimes(1));
    // A late report of the turn's end changes nothing.
    const back = await login(turn.nodeId, turn.keys);
    back.send({ type: 'turn-ended', sessionKey: SESSION, turnId: turn.spawn.turnId, cleared: true });
    await back.next('turn-ended-ack');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(gitEnds).toHaveBeenCalledTimes(1);
    expect(authority.revoke).toHaveBeenCalledTimes(1);
  }, 60_000);
});

// Review round 1 of #1679 — what the main side gave up on, or what a client gave up on, never runs after the re-attach.
describe('RN-10b review R1 — withdrawn, not replayed', () => {
  it('G6 — a `process-control` call that timed out while the node was away never reaches the node', async () => {
    const turn = await runningTurn();
    turn.peer.socket.terminate();
    turn.data.terminate();
    await vi.waitFor(() => expect(turn.link.state).toBe('detached'));
    const caller = (main.services.nodeTurns as unknown as NodeTurns)
      .liveCallers()
      .find((c) => c.sessionKey === SESSION);
    if (!caller) throw new Error('no live caller for the turn');
    await expect(caller.call('process-control', { pid: '123', action: 'pause' })).rejects.toThrow(/in time/);
    const back = await login(turn.nodeId, turn.keys);
    back.send({ type: 'resume-turn', sessionKey: SESSION, turnId: turn.spawn.turnId, resume: turn.secret });
    const grant = await back.next('resume-channel');
    turn.data = await dial(grant.channelId, grant.token, turn.link);
    // A frame after it, to know the replay has come through.
    turn.link.send({
      ch: 'rpc',
      type: 'call',
      id: 0x40000001,
      method: 'git-credential',
      token: turn.spawn.turnToken as string,
      params: {},
    });
    await vi.waitFor(() =>
      expect(turn.received.some((f) => 'ch' in f && f.ch === 'rpc' && f.type !== 'call' && f.id === 0x40000001)).toBe(
        true,
      ),
    );
    expect(turn.received.filter((f) => 'ch' in f && f.ch === 'rpc' && f.type === 'call')).toEqual([]);
  }, 60_000);

  it('G5 — an LLM exchange a client canceled while the node was away is withdrawn: upstream gets only the retry', async () => {
    const turn = await runningTurn();
    // The first exchange answered and done, so only new ones count below.
    upstreamRequests[0].res.writeHead(200).end('{}');
    await vi.waitFor(() => expect(apiFrames(turn).some((f) => f.type === 'end')).toBe(true));
    turn.peer.socket.terminate();
    turn.data.terminate();
    await vi.waitFor(() => expect(turn.link.state).toBe('detached'));
    const request = (id: number) => {
      turn.link.send({
        ch: 'api',
        type: 'request',
        id,
        method: 'POST',
        path: '/v1/messages',
        headers: { 'x-api-key': turn.spawn.turnToken as string, 'content-type': 'application/json' },
      });
      turn.link.send({ ch: 'api', type: 'body', id, data: toWireData(Buffer.from(JSON.stringify({ model: MODEL }))) });
      turn.link.send({ ch: 'api', type: 'end', id });
    };
    // While away: a request, its client gives up (what the turn proxy does: withdraw, then abort), its retry.
    request(2);
    expect(turn.link.withdraw('api', 2, ['request', 'body', 'end'])).toBe(3);
    turn.link.send({ ch: 'api', type: 'abort', id: 2, message: 'the client went away' });
    request(3);
    const back = await login(turn.nodeId, turn.keys);
    back.send({ type: 'resume-turn', sessionKey: SESSION, turnId: turn.spawn.turnId, resume: turn.secret });
    const grant = await back.next('resume-channel');
    turn.data = await dial(grant.channelId, grant.token, turn.link);
    await vi.waitFor(() => expect(upstreamRequests).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(upstreamRequests).toHaveLength(2);
  }, 60_000);
});

// Review round 2 of #1679 — a side-effecting call is refused by the node once its caller gave up, wherever it was.
describe('RN-10b review R2 — H2: a node-clock deadline on a side-effecting call', () => {
  it('a 0.6.0 node’s process-control call carries the caller’s deadline in the node’s own clock', async () => {
    const turn = await runningTurn();
    const caller = (main.services.nodeTurns as unknown as NodeTurns)
      .liveCallers()
      .find((c) => c.sessionKey === SESSION);
    if (!caller) throw new Error('no live caller for the turn');
    const before = Date.now();
    const pending = caller.call('process-control', { pid: '123', start: 'x', action: 'pause' }).catch(() => undefined);
    const call = (await vi.waitFor(() => {
      const frame = turn.received.find(
        (f) => 'ch' in f && f.ch === 'rpc' && f.type === 'call' && f.method === 'process-control',
      );
      if (!frame) throw new Error('no call yet');
      return frame;
    })) as Extract<Frame, { ch: 'rpc'; type: 'call' }>;
    const deadline = Number(call.params.deadline);
    // The test's node clock is this clock: the deadline is when the caller gives up, never later.
    expect(deadline).toBeGreaterThanOrEqual(before);
    expect(deadline).toBeLessThanOrEqual(Date.now() + RPC_TIMEOUT_MS);
    await pending;
    // By the time the caller has its failure, the deadline has come: the node refuses the call from then on.
    expect(Date.now()).toBeGreaterThanOrEqual(deadline);
  }, 60_000);
});

// Review round 3 of #1679 — the dashboard gives a pause up after its own 15 s: the call's timeout and the deadline the node
// enforces never outlive that, whatever the general rpc timeout is.
describe('RN-10b review R3 — J2: a pause never outlives the dashboard’s give-up', () => {
  it('the dashboard’s give-up (its client constant) is later than the pause’s timeout and deadline', () => {
    const page = fs.readFileSync(path.join(__dirname, '..', '..', 'conversation', 'dashboard.ts'), 'utf8');
    const dashboardGiveUp = Number(page.match(/var PROCS_CONTROL_TIMEOUT_MS = (\d+);/)?.[1]);
    expect(dashboardGiveUp).toBeGreaterThan(0);
    expect(NODE_PROCESS_CONTROL_TIMEOUT_MS).toBeLessThan(dashboardGiveUp);
  });

  it('with the 60 s rpc timeout of production, a process-control call’s deadline is the pause’s own, not 60 s', async () => {
    await main.close();
    main = await startRoutesServer({
      dataDir,
      hub: { pingIntervalMs: 60_000, resumeWindowMs: WINDOW_MS },
      gitAuthority: authority,
      llmModels: () => [MODEL],
      onTurnCleared: () => undefined,
      nodeRpcTimeoutMs: 60_000,
    });
    const turn = await runningTurn();
    const caller = (main.services.nodeTurns as unknown as NodeTurns)
      .liveCallers()
      .find((c) => c.sessionKey === SESSION);
    if (!caller) throw new Error('no live caller for the turn');
    const sent = Date.now();
    void caller.call('process-control', { pid: '123', start: 'x', action: 'pause' }).catch(() => undefined);
    const call = (await vi.waitFor(() => {
      const frame = turn.received.find(
        (f) => 'ch' in f && f.ch === 'rpc' && f.type === 'call' && f.method === 'process-control',
      );
      if (!frame) throw new Error('no call yet');
      return frame;
    })) as Extract<Frame, { ch: 'rpc'; type: 'call' }>;
    expect(Number(call.params.deadline)).toBeLessThanOrEqual(Date.now() + NODE_PROCESS_CONTROL_TIMEOUT_MS);
    expect(Number(call.params.deadline)).toBeGreaterThanOrEqual(sent);
  }, 60_000);
});
