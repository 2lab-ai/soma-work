/**
 * RN-10b (#1676, A52) end to end — a node turn survives a short drop of its connections: the real routes and hub, the
 * node agent (`startAgent`, agent 0.6.0) running a stand-in CLI that echoes its stdin, and between them a TCP proxy
 * that cuts connections the way a network blip does (both ends see an abrupt close; what was in flight is lost) and
 * refuses new ones while the outage lasts.
 *
 * - control and data cut mid-stream, input sent while the node is away: the CLI keeps running, the agent reconnects
 *   and re-attaches the turn, and every line comes back exactly once, in order — then the turn ends normally;
 * - only the data connection cut: re-attached on the same control connection;
 * - away past the window: the main side fails the turn with the fixed reason; the agent, refused on its return, ends
 *   the CLI and confirms it gone (`turn-ended {cleared: true}` — the session's hold is released only then);
 * - the main host killed and started again within the window: it knows no turn, so the CLI is ended — and only then the
 *   next turn of its session comes to the node; while an earlier turn does not end, or gives no sign that its processes
 *   are gone, the later one does not.
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChannelClose, Frame, FrameChannel } from '@soma/remote-node';
import { connectionLostReason } from '@soma/remote-node/turn-link';
import { type AgentTiming, DEFAULT_AGENT_TIMING, type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import { RECONNECT_INITIAL_MS, RECONNECT_MAX_MS } from '@soma/soma-agent/backoff';
import type { NodeCredentials } from '@soma/soma-agent/credentials';
import { agentPaths } from '@soma/soma-agent/paths';
import { registerNode } from '@soma/soma-agent/register';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteClaudeProcess } from '../../agent-runtime/remote/remote-claude-process';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { WAITING_CHANNEL_TOKEN_TTL_MS } from '../hub';
import { deferredChannel, splitTurnChannel } from '../turn-channel';

const OWNER = 'U0NODEOWNR10';
const CLI_VERSION = '2.1.321';
const SDK_VERSION = '9.9.1';
const HUB_WINDOW_MS = 4_000;

/** A TCP proxy in front of the main host: it can cut its connections (all, or by kind) and refuse new ones. */
interface Proxy {
  readonly url: string;
  cut(kind?: 'control' | 'data'): void;
  block(on: boolean): void;
  /** Another main host stands behind it from now on. */
  target(port: number): void;
  close(): Promise<void>;
}

async function startProxy(targetPort: number): Promise<Proxy> {
  let target = targetPort;
  const pairs = new Set<{ client: net.Socket; upstream: net.Socket; kind: string }>();
  let blocked = false;
  const server = net.createServer((client) => {
    if (blocked) {
      client.destroy();
      return;
    }
    const upstream = net.connect(target, '127.0.0.1');
    const pair = { client, upstream, kind: 'other' };
    pairs.add(pair);
    let first = true;
    client.on('data', (chunk: Buffer) => {
      if (first) {
        first = false;
        const head = chunk.toString('latin1', 0, Math.min(chunk.length, 256));
        pair.kind = head.includes('/agent/channel/') ? 'data' : head.includes('/agent/connect') ? 'control' : 'other';
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => client.write(chunk));
    const end = () => {
      client.destroy();
      upstream.destroy();
      pairs.delete(pair);
    };
    for (const socket of [client, upstream]) {
      socket.on('close', end);
      socket.on('error', end);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    cut(kind) {
      for (const pair of [...pairs]) {
        if (kind && pair.kind !== kind) continue;
        pair.client.destroy();
        pair.upstream.destroy();
        pairs.delete(pair);
      }
    },
    block(on) {
      blocked = on;
    },
    target(port) {
      target = port;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const pair of pairs) {
          pair.client.destroy();
          pair.upstream.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

async function waitFor(probe: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      // What the agent did is the first thing to read when this fails on a loaded runner.
      throw new Error(
        `timed out after ${timeoutMs} ms waiting for ${what}; agent log:\n${agentLog.slice(-20).join('\n')}`,
      );
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

let root: string;
let main: RoutesServer;
let proxy: Proxy;
let agent: RunningAgent;
let credentials: NodeCredentials;
let cleared: string[];
/** What the node's scan for processes a turn left finds. */
let findMarked: () => Promise<number[]>;
/** What the node waits for before it has the CLI (a download). */
let cliFetched: () => Promise<void>;
/**
 * The next turn's CLI is fetched only once it is released; the later ones have theirs at once, or — one download for all
 * that need the same version, as the cache has it — when that one is there (`shared`).
 */
function holdNextFetch(shared = false): { begun: boolean; release: () => void } {
  const hold = { begun: false, release: () => {} };
  const fetched = new Promise<void>((resolve) => (hold.release = resolve));
  cliFetched = () => {
    hold.begun = true;
    if (!shared) cliFetched = async () => {};
    return fetched;
  };
  return hold;
}
const agentLog: string[] = [];

async function startNode(agentWindowMs: number, timing: Partial<AgentTiming> = {}): Promise<void> {
  const nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome, { recursive: true });
  // A stand-in CLI: answers --version like the real one, otherwise echoes its stdin to its stdout. It takes its time to
  // end (SIGTERM is not enough), as one does that still has something to write down.
  const cli = path.join(root, 'claude');
  fs.writeFileSync(
    cli,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${CLI_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" -e "process.on('SIGTERM', () => {}); process.stdin.pipe(process.stdout)"\n`,
    { mode: 0o755 },
  );
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: proxy.url, token: issued.token, paths, userHome: nodeHome, name: 'rn10b' });
  agent = startAgent({
    paths,
    credentials,
    cliCache: { resolve: () => cliFetched().then(() => cli), cached: () => [] },
    cliEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: nodeHome },
    timing: {
      reconnectInitialMs: 50,
      reconnectMaxMs: 200,
      pingIntervalMs: 200,
      deadAfterMs: 5_000,
      controlLossGraceMs: 800,
      killGraceMs: 300,
      // A cleanup the node could not confirm under load is swept again soon (its `turn-ended` then releases the hold).
      orphanRetryMs: 500,
      resumeWindowMs: agentWindowMs,
      resumeAnswerMs: 3_000,
      resumeRetryMs: 200,
      ...timing,
    },
    random: () => 1,
    // The marker scan reads every same-user process orphaned during the turn; on a shared runner other jobs' orphans
    // can make it incomplete (cleanup unconfirmed). This test is about the connection, not that sweep: none here.
    processes: { findMarked: () => findMarked() },
    log: (line) => agentLog.push(line),
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
}

interface MainTurn {
  readonly channel: FrameChannel;
  readonly closes: ChannelClose[];
  readonly exits: Frame[];
  readonly errors: string[];
  /** What the node said of the turn's conversation copy (`seal` = nothing of it is missing). */
  readonly mirrored: string[];
  stdout(): string;
  input(line: string): void;
}

/** The main host anew, before the node has come: a channel token is good for this long there. */
async function mainWithTokensFor(waitingChannelTokenTtlMs: number): Promise<void> {
  await main.close();
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    // (An agent that dials at once or not at all gets 300 ms.)
    hub: { resumeWindowMs: HUB_WINDOW_MS, channelTokenTtlMs: 300, waitingChannelTokenTtlMs },
    onTurnCleared: (_sessionKey, turnId) => cleared.push(turnId),
  });
  proxy.target(Number(new URL(main.url).port));
}

/** A folder of the node's a CLI can start in. */
function folderFor(turnId: string): string {
  const folder = path.join(credentials.workRoot, turnId);
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** `folder`: one the node is to make itself. */
async function startEchoTurn(turnId: string, thread = turnId, folder?: string): Promise<MainTurn> {
  // As in `node-turns.ts`: what is sent before the node has dialled waits here.
  const channel = deferredChannel(
    main.services.hub.openChannel(credentials.nodeId, {
      sessionKey: `work:C1676:${thread}`,
      turnId,
      sdkVersion: SDK_VERSION,
      cliVersion: CLI_VERSION,
      afterEarlierTurn: true, // as of a card that ran there before
    }),
  );
  const out: Buffer[] = [];
  const closes: ChannelClose[] = [];
  const exits: Frame[] = [];
  const errors: string[] = [];
  const mirrored: string[] = [];
  channel.onFrame((frame) => {
    if ('ch' in frame && frame.ch === 'mirror') mirrored.push(frame.type);
    if (frame.type === 'stdout') out.push(Buffer.from(frame.data, 'base64'));
    if (frame.type === 'exit') exits.push(frame);
    if (frame.type === 'error') errors.push(frame.message);
  });
  channel.onClose((info) => closes.push(info));
  const cwd = folder ? path.join(credentials.workRoot, folder) : folderFor(turnId);
  channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI_VERSION, turnId, mirror: { held: [] } });
  return {
    channel,
    closes,
    exits,
    errors,
    mirrored,
    stdout: () => Buffer.concat(out).toString('utf8'),
    input: (line) => {
      channel.send({ type: 'stdin', data: Buffer.from(`${line}\n`).toString('base64') });
    },
  };
}

function cliPid(turnId: string): number | undefined {
  const line = agentLog.find((l) => l.includes(`turn ${turnId})`) && l.includes('started (pid'));
  const match = line?.match(/pid (\d+)/);
  return match ? Number(match[1]) : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const lines = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line-${from + i}`);

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn10b-e2e-')));
  cleared = [];
  findMarked = async () => [];
  cliFetched = async () => {};
  agentLog.length = 0;
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    hub: { resumeWindowMs: HUB_WINDOW_MS },
    onTurnCleared: (_sessionKey, turnId) => cleared.push(turnId),
  });
  proxy = await startProxy(Number(new URL(main.url).port));
}, 60_000);

afterEach(async () => {
  await agent?.stop();
  await proxy?.close();
  await main?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('RN-10b end to end — a node turn survives a short connection drop', { timeout: 120_000 }, () => {
  it('control and data cut mid-stream, input sent while away: the CLI runs on, every line once, in order', async () => {
    await startNode(30_000);
    const turn = await startEchoTurn('resume-both');
    for (const line of lines(20)) turn.input(line);
    await waitFor(() => turn.stdout().includes('line-10\n'), 15_000, 'the first lines echoed');
    const pid = cliPid('resume-both');
    expect(pid).toBeDefined();

    // The network goes: both connections cut at once, nothing new gets through for a while.
    proxy.block(true);
    proxy.cut();
    for (const line of lines(20, 21)) turn.input(line);
    await new Promise((r) => setTimeout(r, 700));
    expect(turn.channel.isClosed).toBe(false);
    expect(alive(pid as number)).toBe(true);

    proxy.block(false);
    await waitFor(() => turn.stdout().includes('line-40\n'), 20_000, 'every line echoed after the reconnect');
    expect(turn.stdout().trimEnd().split('\n')).toEqual(lines(40));
    expect(agentLog.some((l) => l.includes('re-attached'))).toBe(true);

    // The turn then ends as any turn does: its exit, its hold released once the node confirms the CLI gone.
    turn.channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exits.length === 1, 15_000, 'the exit');
    expect(turn.exits[0]).toMatchObject({ type: 'exit', code: 0 });
    await waitFor(() => turn.closes.length === 1, 10_000, 'the channel closed');
    await waitFor(() => cleared.includes('resume-both'), 40_000, 'the hold released');
  });

  it('only the data connection cut: re-attached on the same control connection, nothing lost or twice', async () => {
    await startNode(30_000);
    const turn = await startEchoTurn('resume-data');
    for (const line of lines(10)) turn.input(line);
    await waitFor(() => turn.stdout().includes('line-5\n'), 15_000, 'the first lines echoed');
    proxy.cut('data');
    for (const line of lines(10, 11)) turn.input(line);
    await waitFor(() => turn.stdout().includes('line-20\n'), 20_000, 'every line echoed');
    expect(turn.stdout().trimEnd().split('\n')).toEqual(lines(20));
    expect(main.services.hub.isOnline(credentials.nodeId)).toBe(true);
    turn.channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exits.length === 1, 15_000, 'the exit');
  });

  it('away past the window: the turn fails with the fixed reason; on return the CLI is ended and confirmed gone', async () => {
    await startNode(60_000);
    const turn = await startEchoTurn('resume-late');
    turn.input('line-1');
    await waitFor(() => turn.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const pid = cliPid('resume-late') as number;
    proxy.block(true);
    proxy.cut();
    await waitFor(() => turn.closes.length === 1, HUB_WINDOW_MS + 5_000, 'the main side giving up');
    expect(turn.closes[0]?.reason).toBe(connectionLostReason(HUB_WINDOW_MS));
    // Nothing released by the failure: the CLI may still run there.
    expect(cleared).toEqual([]);
    proxy.block(false);
    await waitFor(() => cleared.includes('resume-late'), 40_000, 'the node confirming the CLI gone');
    expect(alive(pid)).toBe(false);
    expect(agentLog.some((l) => l.includes('refused to re-attach it (unknown-turn)'))).toBe(true);
  });

  it('the main host killed and started again at once: the cut turn’s CLI ends before the next one of its session starts', async () => {
    await startNode(60_000, { killGraceMs: 60_000 }); // the cut turn's CLI ends when this test says so
    const cut = await startEchoTurn('cut', 'thread');
    cut.input('line-1');
    await waitFor(() => cut.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const old = cliPid('cut') as number;
    proxy.block(true);
    proxy.cut();
    const dead = main;
    main = await startRoutesServer({ dataDir: path.join(root, 'main-data'), onTurnCleared: () => {} });
    proxy.target(Number(new URL(main.url).port));
    proxy.block(false);
    try {
      await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 10_000, 'the node online again');
      const resumed = await startEchoTurn('resumed', 'thread');
      const other = await startEchoTurn('other');
      other.input('line-3');
      await waitFor(() => other.stdout().includes('line-3\n'), 15_000, 'another session’s turn, which does not wait');
      expect(alive(old)).toBe(true);
      expect(cliPid('resumed')).toBeUndefined();
      // The new main host's answer has begun its end; it takes its time.
      expect(agentLog.some((line) => line.includes('refused to re-attach it (unknown-turn)'))).toBe(true);
      process.kill(old, 'SIGKILL');
      resumed.input('line-2');
      await waitFor(() => resumed.stdout().includes('line-2\n'), 15_000, 'the resumed turn to answer');
    } finally {
      for (const turn of ['cut', 'resumed', 'other']) {
        const pid = cliPid(turn);
        if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGKILL');
      }
      await dead.close();
    }
  });

  it('an earlier turn of the session that does not end: the later one does not come to the node, and says so', async () => {
    await mainWithTokensFor(5_000);
    await startNode(60_000, { earlierTurnWaitMs: 500 });
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const second = await startEchoTurn('second', 'thread');
    await waitFor(() => second.closes.length === 1, 15_000, 'the second turn over');
    // Not `lost`: it is there. The turn itself asks once more (`node-turn-again.test.ts`).
    expect(second.closes[0]).toEqual({ initiatedLocally: false, neverOpened: true, reason: expect.any(String) });
    expect(second.closes[0].reason).toContain('has not ended on the node');
    expect(agentLog.filter((l) => l.includes('an earlier turn of its session has not ended here'))).toHaveLength(1);
    expect(cliPid('second')).toBeUndefined();
    first.input('line-2');
    await waitFor(() => first.stdout().includes('line-2\n'), 15_000, 'the first turn going on');
    // The settings both ship with: the node gives up, or dials, while the token is still good.
    expect(DEFAULT_AGENT_TIMING.earlierTurnWaitMs).toBeLessThanOrEqual(WAITING_CHANNEL_TOKEN_TTL_MS - 10_000);
  });

  it('… as long as the main side lets it, when that is less than the node would wait', async () => {
    await mainWithTokensFor(2_000);
    await startNode(60_000);
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const second = await startEchoTurn('second', 'thread');
    await waitFor(() => second.closes.length === 1, 15_000, 'the second turn over');
    const gaveUp = () => agentLog.some((l) => l.includes('an earlier turn of its session has not ended here'));
    await waitFor(gaveUp, 1_000, 'the node to have given up too');
  });

  it('one that ends late: the later turn has waited, and goes on with what it was asked', async () => {
    await mainWithTokensFor(30_000);
    await startNode(60_000);
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const second = await startEchoTurn('second', 'thread');
    second.input('line-2');
    await new Promise((r) => setTimeout(r, 1_500)); // longer than a token of an agent that does not wait
    expect(second.closes).toEqual([]);
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => second.stdout().includes('line-2\n'), 15_000, 'the second turn to answer');
  });

  it('… nor does it when the earlier one ended, but the look that sees it comes too late', async () => {
    await mainWithTokensFor(5_000);
    await startNode(60_000, { earlierTurnWaitMs: 1_000, earlierTurnLookMs: 2_000 });
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const second = await startEchoTurn('second', 'thread');
    await new Promise((r) => setTimeout(r, 300)); // it waits
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => second.closes.length === 1, 15_000, 'the second turn over');
    expect(second.closes[0]).toMatchObject({ neverOpened: true });
    expect(first.exits).toMatchObject([{ cleared: true }]);
    expect(cliPid('second')).toBeUndefined();
  });

  it('a turn stopped while it waits for the earlier one starts nothing when its time comes', async () => {
    await startNode(60_000);
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const fetched = holdNextFetch();
    const second = await startEchoTurn('second', 'thread');
    await new Promise((r) => setTimeout(r, 300)); // it waits
    second.channel.send({ type: 'kill', signal: 'SIGTERM' });
    // The node answers a call that comes too early: then it has the kill before it, too, and its CLI is not here yet.
    let answered = false;
    second.channel.onFrame((frame) => (answered ||= 'ch' in frame && frame.ch === 'rpc' && frame.type === 'fail'));
    second.channel.send({ ch: 'rpc', type: 'call', id: 1, method: 'processes', token: 't'.repeat(43), params: {} });
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => fetched.begun && answered, 15_000, 'the node to have the kill');
    fetched.release();
    await waitFor(() => second.closes.length === 1, 15_000, 'the second turn over');
    expect(second.errors.join()).toContain('the main side ended the turn before its CLI started');
    expect(second.exits).toMatchObject([{ cleared: true }]);
    expect(second.mirrored).toEqual(['seal']); // nobody writes any more: its copy stays complete
    expect(cliPid('second')).toBeUndefined();
  });

  it('a turn stopped while the node still gets its CLI: the stop is there at once, no CLI starts, the next turn goes on', async () => {
    await startNode(60_000);
    const fetched = holdNextFetch();
    const stop = new AbortController();
    const ref = { sessionKey: 'work:C1676:thread', sdkVersion: SDK_VERSION, cliVersion: CLI_VERSION };
    const channel = deferredChannel(main.services.hub.openChannel(credentials.nodeId, { ...ref, turnId: 'fetching' }));
    const split = splitTurnChannel(channel);
    const stopped = new RemoteClaudeProcess({
      channel: split.stdio,
      spawn: { cwd: folderFor('fetching'), args: ['echo'], env: {}, cliVersion: CLI_VERSION, turnId: 'fetching' },
      abort: stop.signal,
    });
    const exits: unknown[] = [];
    stopped.on('error', () => undefined);
    stopped.on('exit', (...args) => exits.push(args));
    await waitFor(() => fetched.begun && channel.neverOpened === false, 15_000, 'the node to have the spawn');
    stop.abort(); // the SDK's own signal would come two seconds later
    let answered = false;
    split.onTurnFrame((frame) => (answered ||= frame.ch === 'rpc' && frame.type === 'fail'));
    split.sendTurnFrame({ ch: 'rpc', type: 'call', id: 1, method: 'processes', token: 't'.repeat(43), params: {} });
    await waitFor(() => answered, 5_000, 'the node to have the stop, sent before that call');
    fetched.release();
    await waitFor(() => exits.length === 1, 15_000, 'the turn over');
    expect(stopped.exitConfirmed).toBe(true);
    expect(cliPid('fetching')).toBeUndefined();
    const next = await startEchoTurn('next', 'thread');
    next.input('line-1');
    await waitFor(() => next.stdout().includes('line-1\n'), 15_000, 'the next turn to answer');
  });

  it('… and ends at once where it was stopped, so that nothing of it is ever sent; the next turn goes on', async () => {
    await startNode(60_000);
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const stop = new AbortController();
    const ref = { sessionKey: 'work:C1676:thread', sdkVersion: SDK_VERSION, cliVersion: CLI_VERSION };
    const unwanted = new AbortController();
    const request = { ...ref, turnId: 'second', afterEarlierTurn: true, unwanted: unwanted.signal };
    const channel = deferredChannel(main.services.hub.openChannel(credentials.nodeId, request));
    channel.onClose(() => unwanted.abort('closed')); // as in `node-turns.ts`: the node finds its token void when it dials
    const second = new RemoteClaudeProcess({
      channel,
      spawn: { cwd: folderFor('second'), args: ['echo'], env: {}, cliVersion: CLI_VERSION, turnId: 'second' },
      abort: stop.signal,
    });
    const exits: unknown[] = [];
    second.on('exit', (...args) => exits.push(args));
    await new Promise((r) => setTimeout(r, 300)); // it waits
    stop.abort();
    await new Promise((r) => setImmediate(r));
    expect(exits).toEqual([[null, 'SIGTERM']]);
    expect(second.exitConfirmed).toBe(true);
    // The node is told: it does not wait on, and it does not dial with a void token when its time would have come.
    const dials = vi.spyOn(main.services.hub, 'claimChannel');
    const stoppedThere = () => agentLog.some((l) => l.includes('its turn was stopped while it waited'));
    await waitFor(stoppedThere, 5_000, 'the node to end that wait');
    const third = await startEchoTurn('third', 'thread');
    third.input('line-3');
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => third.stdout().includes('line-3\n'), 15_000, 'the next turn to answer');
    expect(cliPid('second')).toBeUndefined();
    expect(dials).toHaveBeenCalledTimes(1); // the third's
  });

  it('… also between the node’s dial and its first message: the node is free for the next turn at once', async () => {
    await startNode(60_000);
    const stop = new AbortController();
    const ref = { sessionKey: 'work:C1676:thread', sdkVersion: SDK_VERSION, cliVersion: CLI_VERSION };
    const opening = main.services.hub.openChannel(credentials.nodeId, { ...ref, turnId: 'stopped' });
    const channel = deferredChannel(opening);
    const stopped = new RemoteClaudeProcess({
      channel,
      spawn: { cwd: folderFor('stopped'), args: ['echo'], env: {}, cliVersion: CLI_VERSION, turnId: 'stopped' },
      abort: stop.signal,
    });
    const exits: unknown[] = [];
    stopped.on('exit', (...args) => exits.push(args));
    await opening; // the node has dialled, and nothing of it was read since
    expect(channel.neverOpened).toBe(true);
    stop.abort();
    await Promise.resolve();
    expect(exits).toEqual([[null, 'SIGTERM']]);
    const next = await startEchoTurn('next', 'thread');
    next.input('line-1');
    // The agent has a turn whose connection went: it asks for it back and is refused, long before its window is over.
    await waitFor(() => next.stdout().includes('line-1\n'), 10_000, 'the next turn to answer');
    expect(cliPid('stopped')).toBeUndefined();
  });

  it('a stop while the connection of a running CLI is gone goes to the node, as before', async () => {
    await startNode(60_000);
    const ref = { sessionKey: 'work:C1676:running', sdkVersion: SDK_VERSION, cliVersion: CLI_VERSION };
    const running = new RemoteClaudeProcess({
      channel: deferredChannel(main.services.hub.openChannel(credentials.nodeId, { ...ref, turnId: 'running' })),
      spawn: { cwd: folderFor('running'), args: ['echo'], env: {}, cliVersion: CLI_VERSION, turnId: 'running' },
    });
    const exits: unknown[] = [];
    running.on('exit', (...args) => exits.push(args));
    let out = '';
    running.stdout.on('data', (chunk) => {
      out += chunk;
    });
    running.stdin.write('line-1\n');
    await waitFor(() => out.includes('line-1\n'), 15_000, 'the first line echoed');
    proxy.block(true);
    proxy.cut('data');
    await waitFor(() => agentLog.some((l) => l.includes('its connection was lost')), 5_000, 'its connection gone');
    await new Promise((r) => setTimeout(r, 200)); // on the main side too
    expect(running.kill('SIGKILL')).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(exits).toEqual([]); // it may still run there
    proxy.block(false);
    await waitFor(() => exits.length === 1, 15_000, 'the exit');
    expect(exits).toEqual([[null, 'SIGKILL']]);
    expect(running.exitConfirmed).toBe(true);
  });

  it.each([
    'behind an earlier one',
    'at once, while the CLI is fetched',
  ])('two turns of one session that come %s go one after the other', async (how) => {
    await startNode(60_000);
    if (how === 'behind an earlier one') {
      const first = await startEchoTurn('first', 'thread');
      first.input('line-1');
      await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
      setTimeout(() => first.channel.send({ type: 'stdin-end' }), 300);
    } else cliFetched = () => new Promise((r) => setTimeout(r, 500));
    const later = await Promise.all([startEchoTurn('second', 'thread'), startEchoTurn('third', 'thread')]);
    for (const turn of later) turn.input('line-2');
    const answered = () => later.filter((turn) => turn.stdout().includes('line-2\n'));
    await waitFor(() => answered().length === 1, 15_000, 'one of them to answer');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(answered()).toHaveLength(1);
    expect(later.filter((turn) => turn.channel.neverOpened)).toHaveLength(1);
    answered()[0].channel.send({ type: 'stdin-end' });
    await waitFor(() => answered().length === 2, 15_000, 'the other one to answer');
  });

  it('a turn that is still being prepared goes before a later one of its session too', async () => {
    await startNode(60_000);
    const fetched = holdNextFetch();
    const first = await startEchoTurn('first', 'thread');
    await waitFor(() => fetched.begun, 5_000, 'the first turn to be fetching');
    const second = await startEchoTurn('second', 'thread');
    second.input('line-2');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(cliPid('second')).toBeUndefined();
    fetched.release();
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first turn to answer');
    expect(cliPid('second')).toBeUndefined();
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => second.stdout().includes('line-2\n'), 15_000, 'the second turn to answer');
  });

  it('… but not when its main host went away meanwhile: the resume does not wait for it', async () => {
    await startNode(60_000);
    const fetched = holdNextFetch(true);
    await startEchoTurn('cut', 'thread');
    await waitFor(() => fetched.begun, 5_000, 'the first turn to be fetching');
    proxy.block(true);
    proxy.cut();
    const dead = main;
    main = await startRoutesServer({ dataDir: path.join(root, 'main-data'), onTurnCleared: () => {} });
    proxy.target(Number(new URL(main.url).port));
    proxy.block(false);
    try {
      await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 10_000, 'the node online again');
      const resumed = await startEchoTurn('resumed', 'thread');
      resumed.input('line-1');
      await waitFor(() => !resumed.channel.neverOpened, 5_000, 'the resumed turn’s connection');
      expect(cliPid('resumed')).toBeUndefined();
      fetched.release();
      await waitFor(() => resumed.stdout().includes('line-1\n'), 15_000, 'the resumed turn to answer');
      expect(cliPid('cut')).toBeUndefined();
    } finally {
      await dead.close();
    }
  });

  it('nothing of the later turn is on the node before the earlier CLI is gone: no connection, no folder, no copy', async () => {
    await startNode(60_000);
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    const dials = vi.spyOn(main.services.hub, 'claimChannel');
    const second = await startEchoTurn('second', 'thread', 'to-make');
    second.input('line-2');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(dials).not.toHaveBeenCalled();
    expect(second.channel.neverOpened).toBe(true);
    expect(fs.existsSync(path.join(credentials.workRoot, 'to-make'))).toBe(false);
    expect(second.mirrored).toEqual([]);
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => second.stdout().includes('line-2\n'), 15_000, 'the second turn to answer');
    expect(fs.existsSync(path.join(credentials.workRoot, 'to-make'))).toBe(true);
  });

  it.each([
    'the same process, behind a line that was cut',
    'a new one, which knows its nodes from the disk',
  ])('the first resume of a main host that is back finds the node there, with the settings the agent ships with: %s', async (host) => {
    await startNode(60_000, { reconnectInitialMs: RECONNECT_INITIAL_MS, reconnectMaxMs: RECONNECT_MAX_MS });
    await waitFor(() => agent.status().connection === 'online', 5_000, 'the node to hear that it is taken');
    proxy.block(true);
    proxy.cut();
    const before = host.startsWith('a new one') ? main : undefined;
    try {
      if (before) main = await startRoutesServer({ dataDir: path.join(root, 'main-data'), onTurnCleared: () => {} });
      proxy.target(Number(new URL(main.url).port));
      // After the attempts at 1 and 3 s the back-off alone would look again at 7 s.
      await new Promise((r) => setTimeout(r, 3_500));
      proxy.block(false);
      await new Promise((r) => setTimeout(r, 1_500));
      const resumed = await startEchoTurn('resumed'); // not told whether the node is there
      resumed.input('line-1');
      await waitFor(() => resumed.stdout().includes('line-1\n'), 15_000, 'the turn to answer');
    } finally {
      await before?.close();
    }
  });

  it('the data connection cut while the CLI is fetched: the same turn goes on, with what it was sent', async () => {
    await startNode(60_000);
    const fetched = holdNextFetch();
    const turn = await startEchoTurn('kept');
    await waitFor(() => fetched.begun && !turn.channel.neverOpened, 5_000, 'the turn open, and fetching');
    turn.input('line-1');
    // The node answers a call that comes too early: then it has the line before it, too.
    let answered = false;
    turn.channel.onFrame((frame) => (answered ||= 'ch' in frame && frame.ch === 'rpc' && frame.type === 'fail'));
    turn.channel.send({ ch: 'rpc', type: 'call', id: 1, method: 'processes', token: 't'.repeat(43), params: {} });
    await waitFor(() => answered, 5_000, 'the node to have the first line');
    proxy.cut('data');
    turn.input('line-2');
    await waitFor(() => agentLog.some((l) => l.includes('turn kept: re-attached')), 15_000, 'its connection back');
    fetched.release();
    await waitFor(() => turn.stdout().includes('line-2\n'), 15_000, 'the turn to answer');
    expect(turn.stdout().trimEnd().split('\n')).toEqual(lines(2));
    expect(turn.closes).toEqual([]);
  });

  it('an earlier turn that ended without a sign that its processes are gone holds the next one back, until a sweep has it', async () => {
    await mainWithTokensFor(8_000);
    await startNode(60_000, { orphanRetryMs: 60_000, earlierTurnWaitMs: 5_000 });
    const first = await startEchoTurn('first', 'thread');
    findMarked = async () => {
      throw new Error('ps failed');
    };
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => first.exits.length === 1, 15_000, 'the first turn to end');
    expect(first.exits[0]).toMatchObject({ cleared: false });
    const other = await startEchoTurn('other'); // another session's turn does not wait
    other.input('line-2');
    await waitFor(() => other.stdout().includes('line-2\n'), 15_000, 'another session’s turn to answer');

    const held = await startEchoTurn('held', 'thread');
    await waitFor(() => held.closes.length === 1, 15_000, 'the next turn over');
    expect(held.closes[0]).toMatchObject({ neverOpened: true });
    expect(cliPid('held')).toBeUndefined();

    findMarked = async () => [];
    const next = await startEchoTurn('next', 'thread'); // the sweep comes for it, not a minute later
    next.input('line-1');
    await waitFor(() => next.stdout().includes('line-1\n'), 10_000, 'the next turn to answer');
    expect(cleared).toContain('first');
  });

  it('… also when the records could not be read: it goes on by itself once they can', async () => {
    await startNode(60_000, { orphanRetryMs: 300, earlierTurnWaitMs: 5_000 });
    const first = await startEchoTurn('first', 'thread');
    findMarked = async () => {
      throw new Error('ps failed');
    };
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => first.exits.length === 1, 15_000, 'the first turn to end');
    // A file in the folder's place: nobody can read that as one, root neither.
    const run = agentPaths(path.join(root, 'node-home', '.soma-agent')).run;
    fs.renameSync(run, `${run}.away`);
    fs.writeFileSync(run, '');
    try {
      findMarked = async () => [];
      const failed = () => agentLog.filter((line) => /sweep: .*ENOTDIR/.test(line)).length;
      await waitFor(() => failed() >= 1, 15_000, 'a sweep that could not read them');
    } finally {
      fs.rmSync(run);
      fs.renameSync(`${run}.away`, run);
    }
    await waitFor(() => cleared.includes('first'), 15_000, 'the next sweep, without a turn that asks for it');
    const next = await startEchoTurn('next', 'thread');
    next.input('line-1');
    await waitFor(() => next.stdout().includes('line-1\n'), 10_000, 'the next turn to answer');
  });

  it('… and what another session left behind does not use up the sweep that comes for it', async () => {
    await startNode(60_000, { orphanRetryMs: 60_000, earlierTurnLookMs: 1_000 });
    const stray = await startEchoTurn('stray');
    const first = await startEchoTurn('first', 'thread');
    first.input('line-1');
    await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
    // Until the node itself has noted the first turn's end, whatever reaches this side when.
    const noted = `pid ${cliPid('first')}'s turn is not confirmed ended`;
    findMarked = async () => {
      if (!agentLog.some((line) => line.includes(noted))) throw new Error('ps failed');
      return [];
    };
    stray.channel.send({ type: 'stdin-end' });
    await waitFor(() => stray.exits.length === 1, 15_000, 'the other session’s turn to end');
    const next = await startEchoTurn('next', 'thread');
    next.input('line-2');
    await new Promise((r) => setTimeout(r, 1_500)); // it has looked while the first one ran
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => next.stdout().includes('line-2\n'), 15_000, 'the next turn to answer');
    expect(first.exits[0]).toMatchObject({ cleared: false });
  });
});
