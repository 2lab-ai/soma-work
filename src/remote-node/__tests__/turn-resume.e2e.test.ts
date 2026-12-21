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
 *   the CLI and confirms it gone (`turn-ended {cleared: true}` — the session's hold is released only then).
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChannelClose, Frame, FrameChannel } from '@soma/remote-node';
import { connectionLostReason } from '@soma/remote-node/turn-link';
import { type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import type { NodeCredentials } from '@soma/soma-agent/credentials';
import { agentPaths } from '@soma/soma-agent/paths';
import { registerNode } from '@soma/soma-agent/register';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';

const OWNER = 'U0NODEOWNR10';
const CLI_VERSION = '2.1.321';
const SDK_VERSION = '9.9.1';
const HUB_WINDOW_MS = 4_000;

/** A TCP proxy in front of the main host: it can cut its connections (all, or by kind) and refuse new ones. */
interface Proxy {
  readonly url: string;
  cut(kind?: 'control' | 'data'): void;
  block(on: boolean): void;
  close(): Promise<void>;
}

async function startProxy(targetPort: number): Promise<Proxy> {
  const pairs = new Set<{ client: net.Socket; upstream: net.Socket; kind: string }>();
  let blocked = false;
  const server = net.createServer((client) => {
    if (blocked) {
      client.destroy();
      return;
    }
    const upstream = net.connect(targetPort, '127.0.0.1');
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
const agentLog: string[] = [];

async function startNode(agentWindowMs: number): Promise<void> {
  const nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome, { recursive: true });
  // A stand-in CLI: answers --version like the real one, otherwise echoes its stdin to its stdout.
  const cli = path.join(root, 'claude');
  fs.writeFileSync(
    cli,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${CLI_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" -e "process.stdin.pipe(process.stdout)"\n`,
    { mode: 0o755 },
  );
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: proxy.url, token: issued.token, paths, userHome: nodeHome, name: 'rn10b' });
  agent = startAgent({
    paths,
    credentials,
    cliCache: { resolve: async () => cli, cached: () => [] },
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
    },
    random: () => 1,
    // The marker scan reads every same-user process orphaned during the turn; on a shared runner other jobs' orphans
    // can make it incomplete (cleanup unconfirmed). This test is about the connection, not that sweep: none here.
    processes: { findMarked: async () => [] },
    log: (line) => agentLog.push(line),
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
}

interface MainTurn {
  readonly channel: FrameChannel;
  readonly closes: ChannelClose[];
  readonly exits: Frame[];
  stdout(): string;
  input(line: string): void;
}

async function startEchoTurn(turnId: string): Promise<MainTurn> {
  const channel = await main.services.hub.openChannel(credentials.nodeId, {
    sessionKey: `work:C1676:${turnId}`,
    turnId,
    sdkVersion: SDK_VERSION,
    cliVersion: CLI_VERSION,
  });
  const out: Buffer[] = [];
  const closes: ChannelClose[] = [];
  const exits: Frame[] = [];
  channel.onFrame((frame) => {
    if (frame.type === 'stdout') out.push(Buffer.from(frame.data, 'base64'));
    if (frame.type === 'exit') exits.push(frame);
  });
  channel.onClose((info) => closes.push(info));
  const cwd = path.join(credentials.workRoot, turnId);
  fs.mkdirSync(cwd, { recursive: true });
  channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI_VERSION, turnId });
  return {
    channel,
    closes,
    exits,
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
});
