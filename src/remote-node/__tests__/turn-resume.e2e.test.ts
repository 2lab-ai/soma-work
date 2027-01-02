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
 * - the main host killed and started again: the node is back before the first turn is resumed, the cut turn's CLI is
 *   ended, and only then the next turn of its session starts: one CLI of a card at a time;
 * - a turn that waits for an earlier one of its session, behind its data connection: a stop, a lost connection, a main
 *   host that starts again, an earlier turn that does not end.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChannelClose, Frame, FrameChannel, SpawnFrame } from '@soma/remote-node';
import { packPluginBundle } from '@soma/remote-node/plugin-bundle';
import { connectionLostReason, type TurnLink } from '@soma/remote-node/turn-link';
import { type AgentTiming, type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import { RECONNECT_INITIAL_MS, RECONNECT_MAX_MS } from '@soma/soma-agent/backoff';
import type { NodeCredentials } from '@soma/soma-agent/credentials';
import { runnablePath, TURN_TEMP_ROOTS } from '@soma/soma-agent/node-env';
import { agentPaths } from '@soma/soma-agent/paths';
import { registerNode } from '@soma/soma-agent/register';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';

const OWNER = 'U0NODEOWNR10';
const CLI_VERSION = '2.1.321';
const SDK_VERSION = '9.9.1';
const HUB_WINDOW_MS = 10_000;

/** A TCP proxy in front of the main host: it can cut its connections (all, or by kind) and refuse new ones. */
interface Proxy {
  readonly url: string;
  cut(kind?: 'control' | 'data'): void;
  block(on: boolean): void;
  /** Another main host stands behind it from now on. */
  target(port: number): void;
  /** What goes through a connection made from now on takes so long each way (ms). */
  lag(ms: number): void;
  /** No acknowledgment of the main host gets through from now on. */
  noAcks(): void;
  close(): Promise<void>;
}

async function startProxy(targetPort: number): Promise<Proxy> {
  let target = targetPort;
  let lag = 0;
  let deaf = false;
  const pairs = new Set<{ client: net.Socket; upstream: net.Socket; kind: string }>();
  let blocked = false;
  const server = net.createServer((client) => {
    if (blocked) {
      client.destroy();
      return;
    }
    const upstream = net.connect(target, '127.0.0.1');
    const late = lag;
    const pass = (to: net.Socket, chunk: Buffer) => {
      if (late === 0) to.write(chunk);
      else setTimeout(() => to.write(chunk), late);
    };
    const pair = { client, upstream, kind: 'other' };
    pairs.add(pair);
    let first = true;
    client.on('data', (chunk: Buffer) => {
      if (first) {
        first = false;
        const head = chunk.toString('latin1', 0, Math.min(chunk.length, 256));
        pair.kind = head.includes('/agent/channel/') ? 'data' : head.includes('/agent/connect') ? 'control' : 'other';
      }
      pass(upstream, chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (!(deaf && chunk.includes('"type":"ack"'))) pass(client, chunk);
    });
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
    lag(ms) {
      lag = ms;
    },
    noAcks() {
      deaf = true;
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
/** A folder of programs on the node's PATH. */
let bin = '';
let credentials: NodeCredentials;
let cleared: string[];
/** What the node's scan for processes a turn left finds. */
let findMarked: () => Promise<number[]>;
/** What the node waits for before it has the CLI (a download). */
let cliFetched: () => Promise<void>;
const agentLog: string[] = [];

async function startNode(agentWindowMs: number, timing: Partial<AgentTiming> = {}): Promise<void> {
  const nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome, { recursive: true });
  // A stand-in CLI: answers --version like the real one, otherwise echoes its stdin to its stdout. It takes its time to
  // end (SIGTERM is not enough), as one does that still has something to write down; its arguments name its card.
  const cli = path.join(root, 'claude');
  fs.writeFileSync(
    cli,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${CLI_VERSION} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" -e "process.on('SIGTERM', () => {}); process.stdin.pipe(process.stdout)" "${root}" "$1"\n`,
    { mode: 0o755 },
  );
  // The node takes no program from a folder below /tmp, where turns write; that may be the temp folder here.
  const cache = path.resolve('node_modules', '.cache');
  const belowTmp = TURN_TEMP_ROOTS.some((temp) => `${fs.realpathSync(os.tmpdir())}/`.startsWith(`${temp}/`));
  if (belowTmp) fs.mkdirSync(cache, { recursive: true });
  bin = fs.realpathSync(fs.mkdtempSync(path.join(belowTmp ? cache : os.tmpdir(), 'rn10b-bin-')));
  fs.symlinkSync('/bin/echo', path.join(bin, 'tool'));
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: proxy.url, token: issued.token, paths, userHome: nodeHome, name: 'rn10b' });
  agent = startAgent({
    paths,
    credentials,
    cliCache: { resolve: () => cliFetched().then(() => cli), cached: () => [] },
    cliEnv: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: nodeHome },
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
  stdout(): string;
  input(line: string): void;
}

/** `card`: two turns of one card are of one session. */
async function startEchoTurn(turnId: string, card = turnId, more: Partial<SpawnFrame> = {}): Promise<MainTurn> {
  const channel = await main.services.hub.openChannel(credentials.nodeId, {
    sessionKey: `work:C1676:${card}`,
    turnId,
    sdkVersion: SDK_VERSION,
    cliVersion: CLI_VERSION,
  });
  const out: Buffer[] = [];
  const closes: ChannelClose[] = [];
  const exits: Frame[] = [];
  const errors: string[] = [];
  channel.onFrame((frame) => {
    if (frame.type === 'stdout') out.push(Buffer.from(frame.data, 'base64'));
    if (frame.type === 'exit') exits.push(frame);
    if (frame.type === 'error') errors.push(frame.message);
  });
  channel.onClose((info) => closes.push(info));
  const cwd = path.join(credentials.workRoot, turnId);
  fs.mkdirSync(cwd, { recursive: true });
  channel.send({ type: 'spawn', cwd, args: [card], env: {}, cliVersion: CLI_VERSION, turnId, ...more });
  return {
    channel,
    closes,
    exits,
    errors,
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

/** Another main host in the place of this one, which is gone without a word. It knows its nodes from the disk. */
async function mainStartsAgain(): Promise<void> {
  proxy.block(true);
  proxy.cut();
  gone.push(main);
  main = await startRoutesServer({
    dataDir: path.join(root, 'main-data'),
    hub: { resumeWindowMs: HUB_WINDOW_MS },
    onTurnCleared: (_sessionKey, turnId) => cleared.push(turnId),
  });
  proxy.target(Number(new URL(main.url).port));
  proxy.block(false);
}
const gone: RoutesServer[] = [];
/** When a main host that is there again resumes its first card, at the earliest: about a second, and a loaded runner's half. */
const FIRST_RESUME_MS = 1_500;
/** For a test that fails before it has done it. */
const stopLooking: Array<() => void> = [];

/** Looks at the process list, again and again until it is stopped: the most CLIs of `card` there at one time. */
function countClis(card: string): () => Promise<number> {
  let most = 0;
  let stopped = false;
  stopLooking.push(() => (stopped = true));
  const look = () =>
    new Promise<void>((resolve) => {
      execFile('ps', ['-axwwo', 'command='], { maxBuffer: 1 << 26, timeout: 10_000 }, (error, out) => {
        if (error) most = Number.NaN; // what was there then is not known
        const mine = out
          .split('\n')
          .filter((line) => line.startsWith(process.execPath) && line.endsWith(`${root} ${card}`));
        most = Math.max(most, mine.length);
        resolve();
      });
    });
  const looking = (async () => {
    while (!stopped) await look();
  })();
  return async () => {
    stopped = true;
    await looking;
    return most;
  };
}

/** The first turn of `card`, its CLI running. */
async function runningTurn(turnId: string, card: string): Promise<MainTurn> {
  const turn = await startEchoTurn(turnId, card);
  turn.input('line-1');
  await waitFor(() => turn.stdout().includes('line-1\n'), 15_000, 'the first line echoed');
  return turn;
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
  for (const stop of stopLooking.splice(0)) stop();
  await agent?.stop();
  await proxy?.close();
  await main?.close();
  for (const host of gone.splice(0)) await host.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  if (bin) fs.rmSync(bin, { recursive: true, force: true });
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
    const asked: Frame[] = [];
    turn.channel.onFrame((frame) => void (frame.type === 'stderr' && asked.push(frame)));
    for (const line of lines(10)) turn.input(line);
    await waitFor(() => turn.stdout().includes('line-5\n'), 15_000, 'the first lines echoed');
    proxy.cut('data');
    for (const line of lines(10, 11)) turn.input(line);
    await waitFor(() => turn.stdout().includes('line-20\n'), 20_000, 'every line echoed');
    expect(turn.stdout().trimEnd().split('\n')).toEqual(lines(20));
    expect(asked).toEqual([]); // its CLI runs: a stop may come late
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

  // What a deploy does to a card on a node. The settings are the ones the agent ships with.
  it('the main host killed and started again: the node is there in a second, and the card goes on, one CLI at a time', async () => {
    await startNode(60_000, { reconnectInitialMs: RECONNECT_INITIAL_MS, reconnectMaxMs: RECONNECT_MAX_MS });
    await runningTurn('cut', 'card');
    const old = cliPid('cut') as number;
    const stopCounting = countClis('card');
    await mainStartsAgain();
    // Nobody asks whether the node is there: the first resume comes when it comes, once, and is refused without a node.
    await new Promise((r) => setTimeout(r, FIRST_RESUME_MS));
    const resumed = await startEchoTurn('resumed', 'card');
    resumed.input('line-2');
    await waitFor(() => resumed.stdout().includes('line-2\n'), 15_000, 'the resumed turn to answer');
    expect(alive(old)).toBe(false);
    expect(await stopCounting()).toBe(1);
    expect(agentLog.some((l) => l.includes('refused to re-attach it (unknown-turn)'))).toBe(true);
  });

  it('… also when it was away for longer than the first looks of a back-off', async () => {
    await startNode(60_000, { reconnectInitialMs: RECONNECT_INITIAL_MS, reconnectMaxMs: RECONNECT_MAX_MS });
    await waitFor(() => agent.status().connection === 'online', 5_000, 'the node to hear that it is taken');
    proxy.block(true);
    proxy.cut();
    await new Promise((r) => setTimeout(r, 3_500)); // after those at 1 and 3 s it would look again at 7 s
    await mainStartsAgain();
    await new Promise((r) => setTimeout(r, FIRST_RESUME_MS));
    await runningTurn('resumed', 'card');
  });

  describe('a turn that comes while an earlier one of its card has not ended on the node', () => {
    it('waits there until it has, and goes on with what it was asked; another card’s does not wait', async () => {
      await startNode(60_000);
      const first = await runningTurn('first', 'card');
      const stopCounting = countClis('card');
      const second = await startEchoTurn('second', 'card');
      const asked: Frame[] = [];
      second.channel.onFrame((frame) => void (frame.type === 'stderr' && asked.push(frame)));
      second.input('line-2');
      await runningTurn('other', 'another');
      expect(cliPid('second')).toBeUndefined();
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => second.stdout().includes('line-2\n'), 15_000, 'the second turn to answer');
      expect(asked).toEqual([]); // its connection was there all the time
      expect(await stopCounting()).toBe(1);
    });

    it('is refused in words when that takes too long, and the earlier one goes on', async () => {
      await startNode(60_000, { earlierTurnWaitMs: 500 });
      const first = await runningTurn('first', 'card');
      const second = await startEchoTurn('second', 'card');
      await waitFor(() => second.closes.length === 1, 15_000, 'the second turn over');
      expect(second.errors).toEqual(['refused: an earlier turn of its session has not ended here in time']);
      expect(cliPid('second')).toBeUndefined();
      first.input('line-2');
      await waitFor(() => first.stdout().includes('line-2\n'), 15_000, 'the first turn going on');
    });

    it('is over at once when it is stopped: nothing of it starts, and the next one goes on', async () => {
      await startNode(60_000);
      const first = await runningTurn('first', 'card');
      const cwd = path.join(credentials.workRoot, 'to-make');
      const second = await startEchoTurn('second', 'card', { cwd, mirror: { held: [] } });
      let sealed = false;
      second.channel.onFrame((frame) => (sealed ||= 'ch' in frame && frame.ch === 'mirror'));
      const third = await startEchoTurn('third', 'card');
      third.input('line-3');
      await new Promise((r) => setTimeout(r, 300)); // they wait
      // Its result finds no room at first.
      const run = agentPaths(path.join(root, 'node-home', '.soma-agent')).run;
      const digest = createHash('sha256').update('work:C1676:card\0second').digest('hex').slice(0, 32);
      const result = path.join(run, `ended-${digest}.json`);
      fs.mkdirSync(result);
      const onRecord = () =>
        fs
          .readdirSync(run)
          .filter((name) => /^turn-.*\.json$/.test(name))
          .some((name) => fs.readFileSync(path.join(run, name), 'utf8').includes('"second"'));
      second.channel.send({ type: 'kill', signal: 'SIGTERM' });
      await waitFor(() => second.exits.length === 1, 5_000, 'the second turn over');
      expect(onRecord()).toBe(true);
      fs.rmdirSync(result);
      await waitFor(() => !onRecord(), 5_000, 'its record to go by itself');
      expect(second.exits).toMatchObject([{ cleared: true }]);
      expect([cliPid('second'), cliPid('third')]).toEqual([undefined, undefined]);
      // The earlier CLI may still write into the conversation, and works in the card's folder.
      expect([sealed, fs.existsSync(cwd)]).toEqual([false, false]);
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => third.stdout().includes('line-3\n'), 15_000, 'the third turn to answer');
      expect(cliPid('second')).toBeUndefined();
    });

    // Bot review of #1768 at e5384958, and the watch of it: a CLI that starts while nobody can stop it.
    it.each([
      ['data', 'goes on with what it was asked once its connection is back'],
      [undefined, 'goes on with what it was asked once both connections are back'],
      ['data', 'never starts when it was stopped meanwhile'],
      [undefined, 'never starts when it was stopped meanwhile (both connections)'],
    ] as const)('its connection lost (%s) while it waits, and the earlier one ends: it starts nothing meanwhile, and %s', async (kind, what) => {
      await startNode(60_000);
      await runningTurn('first', 'card');
      const cwd = path.join(credentials.workRoot, 'to-make');
      const second = await startEchoTurn('second', 'card', { cwd });
      second.input('line-2');
      await new Promise((r) => setTimeout(r, 300)); // it waits
      proxy.block(true);
      proxy.cut(kind);
      process.kill(cliPid('first') as number, 'SIGKILL');
      await waitFor(() => agentLog.some((l) => l.includes('turn second: its connection was lost')), 5_000, 'the loss');
      await new Promise((r) => setTimeout(r, 1_500));
      // Nothing of it is begun: what it needs (a plugin, an upload) comes over that connection.
      expect([cliPid('second'), fs.existsSync(cwd)]).toEqual([undefined, false]);
      const stopped = what.startsWith('never');
      if (stopped) {
        second.channel.send({ type: 'kill', signal: 'SIGTERM' });
        proxy.lag(150); // the stop is there later than the connection
      } else proxy.cut(); // the control connection goes too, now that the earlier one is over
      proxy.block(false);
      if (stopped) {
        await waitFor(() => second.exits.length === 1, 15_000, 'the second turn over');
        expect(second.exits).toMatchObject([{ cleared: true }]);
        expect(cliPid('second')).toBeUndefined();
      } else {
        await waitFor(() => second.stdout().includes('line-2\n'), 15_000, 'the second turn to answer');
        expect(second.stdout()).toBe('line-2\n');
      }
    });

    // Bot review of #1768 at 839d1617: each of these questions is answered, and the last answer is always on its way.
    it('its connection lost and back, it goes on though the main host asks about it all the time', async () => {
      await startNode(60_000);
      const first = await runningTurn('first', 'card');
      const second = await startEchoTurn('second', 'card');
      second.input('line-2');
      let id = 0;
      let answers = 0;
      second.channel.onFrame((frame) => {
        if ('ch' in frame && frame.ch === 'rpc') answers += 1;
      });
      const asking = setInterval(() => {
        second.channel.send({
          ch: 'rpc',
          type: 'call',
          id: ++id,
          method: 'processes',
          token: 't'.repeat(43),
          params: {},
        });
      }, 30);
      stopLooking.push(() => clearInterval(asking));
      await new Promise((r) => setTimeout(r, 300)); // it waits
      proxy.lag(200);
      proxy.cut('data');
      await waitFor(() => agentLog.some((l) => l.includes('turn second: re-attached')), 10_000, 'its connection back');
      const before = answers;
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => second.stdout().includes('line-2\n'), 15_000, 'the second turn to answer');
      expect(answers).toBeGreaterThan(before);
    });

    // Bot review of #1768 at dc6ef0bb: a loss may begin and end between two looks.
    it('each loss of its connection is asked about, whether a look sees it or not', async () => {
      await startNode(60_000, { earlierTurnLookMs: 60_000 });
      await runningTurn('first', 'card');
      const second = await startEchoTurn('second', 'card');
      const asked: Frame[] = [];
      second.channel.onFrame((frame) => void (frame.type === 'stderr' && asked.push(frame)));
      for (const losses of [1, 2]) {
        await new Promise((r) => setTimeout(r, 300));
        proxy.cut('data');
        await waitFor(() => asked.length === losses, 10_000, `word of loss ${losses}`);
      }
      expect(asked).toEqual([1, 2].map(() => ({ type: 'stderr', data: '' })));
    });

    it('is gone within its link’s window when the connection stays away, its record too; the card goes on after', async () => {
      await startNode(2_000);
      await runningTurn('first', 'card');
      await startEchoTurn('second', 'card');
      const run = agentPaths(path.join(root, 'node-home', '.soma-agent')).run;
      const records = () => fs.readdirSync(run).filter((name) => /^turn-.*\.json$/.test(name)).length;
      await waitFor(() => records() === 2, 5_000, 'both on record');
      await new Promise((r) => setTimeout(r, 300)); // it waits
      proxy.block(true);
      proxy.cut();
      await waitFor(() => records() === 0, 15_000, 'both gone from the node');
      proxy.block(false);
      await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 10_000, 'the node online again');
      await runningTurn('next', 'card');
      expect(cliPid('second')).toBeUndefined();
    });

    it('ends there when the main host starts again: the card’s next turn waits for what is left, and goes on', async () => {
      await startNode(60_000, { killGraceMs: 1_500 }); // so long the first turn's CLI takes to end
      await runningTurn('first', 'card');
      const old = cliPid('first') as number;
      const stopCounting = countClis('card');
      await startEchoTurn('second', 'card');
      await new Promise((r) => setTimeout(r, 300)); // it waits
      await mainStartsAgain();
      await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 10_000, 'the node online again');
      const resumed = await startEchoTurn('resumed', 'card');
      resumed.input('line-3');
      expect(alive(old)).toBe(true);
      await waitFor(() => resumed.stdout().includes('line-3\n'), 15_000, 'the resumed turn to answer');
      expect(alive(old)).toBe(false);
      expect(await stopCounting()).toBe(1);
      expect(agentLog.some((l) => l.includes('turn second: the main host refused to re-attach it'))).toBe(true);
      expect(cliPid('second')).toBeUndefined();
    });

    it.each([
      'behind a running one',
      'while the first one’s CLI is fetched',
    ])('two that come at once %s go one after the other', async (how) => {
      await startNode(60_000);
      const first = how === 'behind a running one' ? await runningTurn('first', 'card') : undefined;
      let fetches = 0;
      cliFetched = () => new Promise((r) => setTimeout(r, fetches++ || first ? 0 : 1_000)); // the second one has it at once
      const stopCounting = countClis('card');
      const later = await Promise.all([startEchoTurn('second', 'card'), startEchoTurn('third', 'card')]);
      for (const turn of later) turn.input('line-2');
      if (first) {
        // Both have their CLI, and wait.
        await waitFor(() => fetches === 2, 15_000, 'both to wait');
        await new Promise((r) => setTimeout(r, 300));
        first.channel.send({ type: 'stdin-end' });
      }
      const answered = () => later.filter((turn) => turn.stdout().includes('line-2\n'));
      await waitFor(() => answered().length === 1, 15_000, 'one of them to answer');
      expect(answered()).toEqual([later[0]]);
      await new Promise((r) => setTimeout(r, 500));
      later[0].channel.send({ type: 'stdin-end' });
      await waitFor(() => answered().length === 2, 15_000, 'the other one to answer');
      expect(await stopCounting()).toBe(1);
    });

    it('… the earlier one is over when its main host went away while its CLI was fetched: the resume does not wait for it', async () => {
      await startNode(60_000);
      let fetched: () => void = () => {};
      const fetching = new Promise<void>((resolve) => (fetched = resolve));
      cliFetched = () => fetching; // one download for all that need the same version, as the cache has it
      const cut = await startEchoTurn('cut', 'card');
      await waitFor(() => cut.channel.neverOpened === false, 5_000, 'the turn open');
      proxy.block(true);
      proxy.cut();
      // By the node itself, before any main host could refuse it.
      await waitFor(() => agentLog.some((l) => l.includes('control: disconnected')), 5_000, 'the node to see it');
      const run = agentPaths(path.join(root, 'node-home', '.soma-agent')).run;
      expect(fs.readdirSync(run).filter((name) => /^turn-.*\.json$/.test(name))).toEqual([]);
      await mainStartsAgain();
      await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 10_000, 'the node online again');
      const resumed = await startEchoTurn('resumed', 'card');
      resumed.input('line-1');
      fetched();
      await waitFor(() => resumed.stdout().includes('line-1\n'), 15_000, 'the resumed turn to answer');
      expect(cliPid('cut')).toBeUndefined();
    });
  });

  it.each([
    'goes on with what it was sent',
    'never starts when it was stopped meanwhile',
  ])('a turn whose data connection goes while its CLI is fetched, and is there before the connection is back, %s', async (what) => {
    await startNode(60_000);
    let fetched: () => void = () => {};
    cliFetched = () => new Promise<void>((resolve) => (fetched = resolve));
    const turn = await startEchoTurn('kept');
    turn.input('line-1');
    await waitFor(() => turn.channel.neverOpened === false, 5_000, 'the turn open');
    await new Promise((r) => setTimeout(r, 300)); // the node has the spawn
    proxy.block(true);
    proxy.cut('data');
    await waitFor(() => agentLog.some((l) => l.includes('turn kept: its connection was lost')), 5_000, 'the loss');
    fetched();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(cliPid('kept')).toBeUndefined();
    const stopped = what.startsWith('never');
    if (stopped) {
      turn.channel.send({ type: 'kill', signal: 'SIGTERM' });
      proxy.lag(150);
    }
    proxy.block(false);
    if (stopped) await waitFor(() => turn.exits.length === 1, 15_000, 'the turn over');
    else await waitFor(() => turn.stdout().includes('line-1\n'), 15_000, 'the turn to answer');
    expect(cliPid('kept') === undefined).toBe(stopped);
    expect(turn.stdout()).toBe(stopped ? '' : 'line-1\n');
  });

  // Bot review of #1768 at 839d1617 (P1 ×4): nothing waits between what is checked of a turn and its CLI.
  describe('a turn whose connection goes while it is made ready', () => {
    const plugins = () => path.join(root, 'node-home', '.soma-agent', 'plugins');
    let repo: string;
    let bundle: { hash: string; bytes: Buffer };
    let asked: number;
    beforeEach(() => {
      asked = 0;
      repo = path.join(root, 'src', 'repo');
      fs.mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q', repo]);
      fs.writeFileSync(path.join(repo, 'tool'), '');
      const source = path.join(root, 'a-plugin');
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, 'README.md'), 'read me');
      bundle = packPluginBundle(source);
    });
    /** A turn with a plugin, which this main host gives when `may` says so. */
    async function withPlugin(turnId: string, checkout: boolean, may = Promise.resolve()): Promise<MainTurn> {
      const turn = await startEchoTurn(turnId, 'card', {
        ...(checkout ? { cwd: repo, checkout: { root: path.dirname(repo), cardFolder: 'card' } } : {}),
        turnToken: 't'.repeat(43),
        profile: { plugins: [bundle.hash], uploads: [], noMcp: [bundle.hash] },
      });
      turn.channel.onFrame((frame) => {
        if (!('ch' in frame) || frame.ch !== 'rpc' || frame.type !== 'call') return;
        asked += 1;
        const { id, params } = frame;
        const at = Number(params.offset);
        const data = bundle.bytes.subarray(at, at + Number(params.length)).toString('base64');
        const result = { size: String(bundle.bytes.length), data };
        const answer = params.kind === 'plugin' ? { type: 'result', result } : { type: 'fail', message: 'none' };
        void may.then(() => turn.channel.send({ ch: 'rpc', id, ...answer } as Frame));
      });
      turn.input('line-1');
      return turn;
    }
    /** … that has all it needs while its connection is away. */
    async function readyWhileAway(checkout: boolean): Promise<MainTurn> {
      const first = await withPlugin('first', false);
      await waitFor(() => first.stdout().includes('line-1\n'), 15_000, 'the plugin in the cache');
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => first.closes.length === 1, 15_000, 'the first turn over');
      let fetched: () => void = () => {};
      cliFetched = () => new Promise<void>((resolve) => (fetched = resolve));
      const turn = await withPlugin('away', checkout);
      await new Promise((r) => setTimeout(r, 300)); // the node has the spawn
      proxy.block(true);
      proxy.cut('data');
      await waitFor(() => agentLog.some((l) => l.includes('turn away: its connection was lost')), 5_000, 'the loss');
      fetched();
      await new Promise((r) => setTimeout(r, 1_500));
      expect(cliPid('away')).toBeUndefined();
      return turn;
    }

    it.each([false, true])('starts once its connection is back, one time (in a checkout: %s)', async (checkout) => {
      await startNode(60_000);
      const turn = await readyWhileAway(checkout);
      proxy.block(false);
      await waitFor(() => turn.stdout().includes('line-1\n'), 15_000, 'it to answer');
      expect(agentLog.filter((l) => l.includes('started (pid') && l.includes('turn away'))).toHaveLength(1);
      // What was made for the start that could not be is gone.
      const roots = fs.readdirSync(path.join(root, 'node-home', '.soma-agent', 'project-config'));
      expect(roots).toHaveLength(1);
    });

    const hooksInTheTree = () =>
      execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', path.join(repo, 'hooks')]);
    const programLeadsIntoIt = () => {
      expect(runnablePath(bin, TURN_TEMP_ROOTS)).toBe(bin); // the node runs programs from there
      fs.rmSync(path.join(bin, 'tool'));
      fs.symlinkSync(path.join(repo, 'tool'), path.join(bin, 'tool'));
    };
    it.each([
      ['its Git runs hooks from a folder in the tree', hooksInTheTree, /checkout/],
      ['a program this node runs leads into it', programLeadsIntoIt, /runs programs from .* the chosen checkout/],
    ] as const)('does not start in a checkout when %s since', async (_what, change, why) => {
      await startNode(60_000);
      const turn = await readyWhileAway(true);
      change();
      proxy.block(false);
      await waitFor(() => turn.closes.length === 1, 15_000, 'the turn over');
      expect(turn.errors).toEqual([expect.stringMatching(why)]);
      expect(cliPid('away')).toBeUndefined();
    });

    it('starts with the plugin it was given, though the copy here was changed since', async () => {
      await startNode(60_000);
      const turn = await readyWhileAway(false);
      const copy = path.join(plugins(), bundle.hash, 'README.md');
      fs.chmodSync(copy, 0o600);
      fs.writeFileSync(copy, 'read this');
      proxy.block(false);
      await waitFor(() => turn.stdout().includes('line-1\n'), 15_000, 'it to answer');
      expect(fs.readFileSync(copy, 'utf8')).toBe('read me');
    });

    // Bot review of #1768 at fec7b536 (P1).
    it('… never, when the main host does not acknowledge what was said to it: it ends, in words', async () => {
      // After its window the link calls nothing a backlog any more, acknowledged or not: a stop may still be on its way.
      const WINDOW_MS = 10_000;
      await startNode(WINDOW_MS, { earlierTurnWaitMs: WINDOW_MS + 4_000 });
      let fetched: () => void = () => {};
      cliFetched = () => new Promise<void>((resolve) => (fetched = resolve));
      const turn = await withPlugin('away', false);
      await new Promise((r) => setTimeout(r, 1_000)); // the node has the spawn, and nothing it said is open
      proxy.noAcks();
      proxy.cut('data');
      await waitFor(() => agentLog.some((l) => l.includes('turn away: re-attached')), 10_000, 'its connection back');
      fetched();
      await waitFor(() => turn.closes.length === 1, 40_000, 'the turn over');
      expect(turn.errors).toEqual(['refused: the main host did not answer on its connection in time']);
      expect(cliPid('away')).toBeUndefined();
    });

    it('is looked at again though its connection is back by then', async () => {
      await startNode(60_000);
      let give: () => void = () => {};
      const turn = await withPlugin('away', true, new Promise((resolve) => (give = resolve)));
      await waitFor(() => asked > 0, 15_000, 'the node to ask for the plugin');
      proxy.cut('data');
      await waitFor(() => agentLog.some((l) => l.includes('turn away: re-attached')), 10_000, 'its connection back');
      await new Promise((r) => setTimeout(r, 1_000)); // and all that was sent again is taken
      hooksInTheTree();
      give();
      await waitFor(() => turn.closes.length === 1, 15_000, 'the turn over');
      expect(cliPid('away')).toBeUndefined();
    });

    it('never starts when it waits for an earlier one in a checkout and both connections go: its owner may take that back', async () => {
      await startNode(60_000);
      const first = await runningTurn('first', 'card');
      const turn = await withPlugin('away', true);
      await new Promise((r) => setTimeout(r, 300)); // it waits
      proxy.cut();
      await waitFor(() => turn.closes.length === 1, 15_000, 'the turn over');
      expect(turn.closes[0].reason).toBe('control connection lost before the CLI started');
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => first.closes.length === 1, 15_000, 'the first turn over');
      await runningTurn('next', 'card');
      expect(cliPid('away')).toBeUndefined();
    });
  });

  it('a turn stopped while its CLI is fetched, with nothing before it here, still seals its conversation', async () => {
    await startNode(60_000);
    let fetched: () => void = () => {};
    cliFetched = () => new Promise<void>((resolve) => (fetched = resolve));
    const turn = await startEchoTurn('stopped', 'card', { mirror: { held: [] } });
    let sealed = false;
    turn.channel.onFrame((frame) => (sealed ||= 'ch' in frame && frame.ch === 'mirror' && frame.type === 'seal'));
    turn.channel.send({ type: 'kill', signal: 'SIGTERM' });
    await waitFor(() => (turn.channel as TurnLink).stats().keptFrames === 0, 15_000, 'the node to have it');
    fetched();
    await waitFor(() => turn.exits.length === 1, 15_000, 'the turn over');
    expect(sealed).toBe(true);
    expect(turn.errors).toEqual(['the main side ended the turn before its CLI started']);
    expect(cliPid('stopped')).toBeUndefined();
  });

  it('a turn whose files are still fetched when both connections go is over, as ever, also when it has waited', async () => {
    await startNode(60_000);
    const first = await runningTurn('first', 'card');
    const hash = 'a'.repeat(64);
    const profile = { plugins: [hash], uploads: [], noMcp: [hash] };
    const turn = await startEchoTurn('fetching', 'card', { turnToken: 't'.repeat(43), profile });
    let asked = false;
    turn.channel.onFrame((frame) => (asked ||= 'ch' in frame && frame.ch === 'rpc' && frame.type === 'call'));
    await new Promise((r) => setTimeout(r, 300)); // it waits
    first.channel.send({ type: 'stdin-end' });
    await waitFor(() => asked, 15_000, 'the node to fetch the plugin');
    proxy.cut();
    await waitFor(() => turn.closes.length === 1, 15_000, 'the turn over');
    expect(turn.closes[0].reason).toBe('control connection lost before the CLI started');
  });

  describe('a turn that comes after one that ended without a sign that its processes are gone', () => {
    const psFails = async () => {
      throw new Error('ps failed');
    };

    it('waits for the sweep that has it, which comes at once; nobody else waits', async () => {
      await startNode(60_000, { orphanRetryMs: 60_000, earlierTurnWaitMs: 5_000 });
      const first = await startEchoTurn('first', 'card');
      findMarked = psFails;
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => first.exits.length === 1, 15_000, 'the first turn to end');
      expect(first.exits[0]).toMatchObject({ cleared: false });
      await runningTurn('other', 'another');
      const held = await startEchoTurn('held', 'card');
      await waitFor(() => held.closes.length === 1, 15_000, 'the next turn over');
      expect(held.errors).toEqual(['refused: an earlier turn of its session has not ended here in time']);
      expect(cliPid('held')).toBeUndefined();
      findMarked = async () => [];
      await runningTurn('next', 'card'); // the sweep comes for it, not a minute later
      expect(cleared).toContain('first');
    });

    it('… also when the records could not be read: it goes on by itself once they can', async () => {
      await startNode(60_000, { orphanRetryMs: 300 });
      const first = await startEchoTurn('first', 'card');
      findMarked = psFails;
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => first.exits.length === 1, 15_000, 'the first turn to end');
      // A file in the folder's place: nobody can read that as one, root neither.
      const run = agentPaths(path.join(root, 'node-home', '.soma-agent')).run;
      fs.renameSync(run, `${run}.away`);
      fs.writeFileSync(run, '');
      try {
        findMarked = async () => [];
        const failed = () => agentLog.some((line) => /sweep: .*ENOTDIR/.test(line));
        await waitFor(failed, 15_000, 'a sweep that could not read them');
      } finally {
        fs.rmSync(run);
        fs.renameSync(`${run}.away`, run);
      }
      await waitFor(() => cleared.includes('first'), 15_000, 'the next sweep, without a turn that asks for it');
      await runningTurn('next', 'card');
    });

    it('… and what another card left behind does not use up the sweep that comes for it', async () => {
      await startNode(60_000, { orphanRetryMs: 60_000, earlierTurnLookMs: 1_000 });
      const stray = await startEchoTurn('stray');
      const first = await runningTurn('first', 'card');
      // Until the node itself has noted the first turn's end, whatever reaches this side when.
      const noted = `pid ${cliPid('first')}'s turn is not confirmed ended`;
      findMarked = async () => (agentLog.some((line) => line.includes(noted)) ? [] : psFails());
      stray.channel.send({ type: 'stdin-end' });
      await waitFor(() => stray.exits.length === 1, 15_000, 'the other card’s turn to end');
      const next = await startEchoTurn('next', 'card');
      next.input('line-2');
      await new Promise((r) => setTimeout(r, 1_500)); // it has looked while the first one ran
      first.channel.send({ type: 'stdin-end' });
      await waitFor(() => next.stdout().includes('line-2\n'), 15_000, 'the next turn to answer');
      expect(first.exits[0]).toMatchObject({ cleared: false });
    });
  });
});
