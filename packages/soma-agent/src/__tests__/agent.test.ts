/**
 * The node agent end to end against a stand-in main host (#1528, .prd/42 §3 · §8):
 *
 *   register → credentials 0600 → dial out (challenge, signed auth) → hello → open-channel → a data WebSocket of its
 *   own → the RN-1 node executor runs the CLI (fetched into the cache and checked) for one turn → exit
 *
 * and what the node does when things go wrong: the control connection drops (reconnect with back-off; after a grace,
 * every CLI still running is ended — no orphan, checked by pid), the main side refuses it (the back-off grows), the
 * node is deleted (`revoked`: every CLI ended, the credentials deleted, an exit code), and a previous agent left CLIs
 * behind (ended at startup). The CLI is a stand-in (`__fixtures__/fake-cli.ts`); the real CLI runs through the same
 * agent in `agent.real-cli.test.ts`.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node';
import { MAX_CONTROL_PATH_FACTS_PATHS } from '@soma/remote-node/control-frames';
import { type Frame, fromWireData, toWireData } from '@soma/remote-node/frames';
import { decodePathFactsAnswer, encodePathFactsQuery } from '@soma/remote-node/path-facts';
import { isProcessAlive } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFakeClaude } from '../__fixtures__/fake-cli';
import { type FakeMain, startFakeMain } from '../__fixtures__/fake-main';
import { type FakeRegistry, packCli, startFakeRegistry } from '../__fixtures__/fake-registry';
import { type AgentTiming, type RunningAgent, startAgent } from '../agent';
import { createCliCache } from '../cli-cache';
import { createCliProcessLedger, newRunId, processStartTime } from '../cli-processes';
import { type NodeCredentials, readCredentials } from '../credentials';
import { EXIT_OK, EXIT_REVOKED } from '../exit-codes';
import { nodeCliEnv } from '../node-env';
import { type AgentPaths, agentPaths } from '../paths';
import { registerNode } from '../register';
import { collectStatus } from '../status';
import { AGENT_VERSION } from '../version';

const SDK = '9.9.1';
const CLI = '2.9.1';
const PKG = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
const MACHINE = { os: process.platform, arch: process.arch, cores: 8, memBytes: 17_179_869_184, hostname: 'test-node' };
const FAST: Partial<AgentTiming> = {
  reconnectInitialMs: 80,
  reconnectMaxMs: 640,
  pingIntervalMs: 200,
  deadAfterMs: 5_000,
  controlLossGraceMs: 800,
  killGraceMs: 300,
};

let work: string;
let registry: FakeRegistry;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-e2e-')));
  registry = await startFakeRegistry();
  registry.publish(PKG, SDK, packCli(work, writeFakeClaude(path.join(work, 'cli-src'), CLI), PKG, SDK));
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});

let root: string;
let userHome: string;
let paths: AgentPaths;
let main: FakeMain;
let credentials: NodeCredentials;
const agents: RunningAgent[] = [];
const logs: string[] = [];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(work, 'case-'));
  userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
  paths = agentPaths(path.join(userHome, '.soma-agent'));
  main = await startFakeMain({ tokens: ['swreg_e2e'] });
  credentials = await registerNode({ url: main.url, token: 'swreg_e2e', paths, userHome, machine: MACHINE });
  logs.length = 0;
});

afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.stop();
  await main.close();
});

function start(timing: Partial<AgentTiming> = FAST, random = () => 1, registryUrl = registry.url): RunningAgent {
  const agent = startAgent({
    paths,
    credentials,
    cliCache: createCliCache({ dir: paths.cliCache, registry: registryUrl }),
    cliEnv: nodeCliEnv(
      { PATH: process.env.PATH, HOME: userHome, AWS_SECRET_ACCESS_KEY: 'agent-own-secret' },
      { cliEnv: { NODE_SETTING: 'from-node-config' } },
    ),
    timing,
    random,
    machine: MACHINE,
    log: (line) => logs.push(line),
  });
  agents.push(agent);
  return agent;
}

async function waitFor<T>(probe: () => T | undefined | false, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Review R1 of #1616 (I6): the installer tells a running agent of the bundle on disk from one of an older bundle.
describe('state.json names the bundle the running agent was started from', { timeout: 30_000 }, () => {
  it('bundleSha256 as given, once the agent holds the home', async () => {
    const agent = startAgent({
      paths,
      credentials,
      cliCache: createCliCache({ dir: paths.cliCache, registry: registry.url }),
      cliEnv: {},
      timing: FAST,
      machine: MACHINE,
      log: (line) => logs.push(line),
      bundleSha256: 'b'.repeat(64),
    });
    agents.push(agent);
    const state = await waitFor(
      () => (fs.existsSync(paths.state) ? JSON.parse(fs.readFileSync(paths.state, 'utf8')) : undefined),
      10_000,
      'state.json',
    );
    expect(state.bundleSha256).toBe('b'.repeat(64));
  });
});

interface Turn {
  readonly frames: Frame[];
  stdout(): string;
  exit(): Extract<Frame, { type: 'exit' }> | undefined;
  closed(): boolean;
}

function watch(channel: FrameChannel): Turn {
  const frames: Frame[] = [];
  let closed = false;
  channel.onFrame((frame) => frames.push(frame));
  channel.onClose(() => {
    closed = true;
  });
  return {
    frames,
    stdout: () =>
      Buffer.concat(frames.flatMap((f) => (f.type === 'stdout' ? [fromWireData(f.data)] : []))).toString('utf8'),
    exit: () => frames.find((f): f is Extract<Frame, { type: 'exit' }> => f.type === 'exit'),
    closed: () => closed,
  };
}

function sessionFolder(name: string): string {
  const dir = path.join(credentials.workRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Start the `tree` CLI on a fresh channel; returns the channel, its record and the CLI's and its child's pids. */
async function startTree(): Promise<{ channel: FrameChannel; turn: Turn; pid: number; child: number }> {
  const channel = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI });
  const turn = watch(channel);
  channel.send({ type: 'spawn', cwd: sessionFolder('tree'), args: ['tree'], env: {}, cliVersion: CLI, turnId: 'tree' });
  const line = await waitFor(() => turn.stdout().split('\n')[0] || undefined, 10_000, 'the tree CLI to report');
  const { pid, child } = JSON.parse(line) as { pid: number; child: number };
  expect(isProcessAlive(pid)).toBe(true);
  expect(isProcessAlive(child)).toBe(true);
  return { channel, turn, pid, child };
}

// Every case starts real processes and downloads a CLI into a fresh cache: give them room on a busy machine.
describe('node agent against a main host', { timeout: 60_000 }, () => {
  it('registers, dials out, authenticates, says hello, and runs one CLI turn on a data channel', async () => {
    const agent = start();
    const auth = await main.waitFor('auth', (e) => e.nodeId === credentials.nodeId);
    expect(auth.verdict).toBe('ok');
    const hello = await main.waitFor('hello');
    expect(hello.frame).toEqual({
      type: 'hello',
      agentVersion: AGENT_VERSION,
      os: MACHINE.os,
      arch: MACHINE.arch,
      cores: MACHINE.cores,
      memBytes: MACHINE.memBytes,
      workRoot: credentials.workRoot,
      cliVersions: [],
      liveTurns: [],
    });
    await waitFor(() => agent.status().connection === 'online', 5_000, 'the agent to be online');

    // The main side asks for a channel; the node dials it at once and fetches and checks the CLI (not cached yet).
    const channel = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI });
    const turn = watch(channel);
    channel.send({
      type: 'spawn',
      cwd: sessionFolder('session-1'),
      args: ['echo'],
      env: { DISABLE_AUTO_COMPACT: '1' },
      cliVersion: CLI,
      turnId: 'turn-1',
    });
    channel.send({ type: 'stdin', data: toWireData(Buffer.from('hello node\n')) });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 10_000, 'the CLI to exit');
    expect(turn.exit()).toEqual({ type: 'exit', code: 0, signal: null, cleared: true });
    expect(turn.stdout()).toBe('hello node\n');
    expect(registry.tarballRequests()).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(path.join(paths.cliCache, SDK, 'claude'))).toBe(true);
    // The finished CLI is no longer in the ledger.
    await waitFor(() => createCliProcessLedger(paths.run).list().length === 0, 3_000, 'the ledger to empty');

    const status = collectStatus({ paths, userHome, uid: 501, run: () => ({ status: 113, stdout: '', stderr: '' }) });
    expect(status).toMatchObject({
      registered: true,
      nodeId: credentials.nodeId,
      url: main.url,
      agent: { running: true, connection: 'online' },
      cliCache: [{ sdkVersion: SDK, cliVersion: CLI }],
    });

    expect(await agent.stop()).toBe(EXIT_OK);
    expect(
      collectStatus({ paths, userHome, uid: 501, run: () => ({ status: 113, stdout: '', stderr: '' }) }).agent,
    ).toMatchObject({
      running: false,
    });
  });

  it('gives the CLI the node env: its own minimal env, its settings, the allowed session keys only', async () => {
    start();
    await main.waitFor('hello');
    const channel = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI });
    const turn = watch(channel);
    channel.send({
      type: 'spawn',
      cwd: sessionFolder('env'),
      args: ['env', '--flag'],
      env: { DISABLE_AUTO_COMPACT: '1', ANTHROPIC_API_KEY: 'main-secret-key', HOME: '/main/home' },
      cliVersion: CLI,
      turnId: 'env',
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 10_000, 'the env CLI to exit');
    const report = JSON.parse(turn.stdout()) as { env: Record<string, string>; cwd: string; argv: string[] };
    expect(report.cwd).toBe(path.join(credentials.workRoot, 'env'));
    expect(report.argv).toEqual(['--flag']);
    expect(report.env.HOME).toBe(userHome);
    expect(report.env.NODE_SETTING).toBe('from-node-config');
    expect(report.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(report.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(report.env.DISABLE_AUTO_COMPACT).toBe('1');
    expect(report.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(JSON.stringify(report.env)).not.toContain('main-secret-key');
    expect(JSON.stringify(report.env)).not.toContain('/main/home');
  });

  it('reconnects with back-off when the control connection drops, and ends every running CLI after the grace', async () => {
    const agent = start();
    await main.waitFor('hello');
    const { turn, pid, child } = await startTree();
    expect(
      createCliProcessLedger(paths.run)
        .list()
        .map((r) => (r.state === 'spawned' ? r.pid : r.state)),
    ).toEqual([pid]);

    const dropped = Date.now();
    main.dropControl(credentials.nodeId);
    // Within the grace the CLI keeps running (a reconnect may be under way).
    await new Promise((r) => setTimeout(r, 200));
    expect(isProcessAlive(pid)).toBe(true);

    // The agent comes back on its own, after the first back-off step (80 ms with the jitter at its top).
    const again = await main.waitFor('auth', (e) => e.at > dropped && e.verdict === 'ok', 5_000);
    expect(again.at - dropped).toBeGreaterThanOrEqual(FAST.reconnectInitialMs as number);
    expect(again.at - dropped).toBeLessThan(3_000);
    await waitFor(() => agent.status().connection === 'online', 5_000, 'online again');

    // After the grace, the CLI tree is gone — the CLI and its child — and so is its record.
    await waitFor(() => !isProcessAlive(pid) && !isProcessAlive(child), 5_000, 'the CLI tree to end');
    const ended = Date.now() - dropped;
    expect(ended).toBeGreaterThanOrEqual(FAST.controlLossGraceMs as number);
    await waitFor(() => createCliProcessLedger(paths.run).list().length === 0, 3_000, 'the ledger to empty');
    await waitFor(() => turn.closed(), 3_000, 'the data channel to close');
    // The node stays usable: a new channel after the reconnect runs a turn.
    const channel = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI });
    const next = watch(channel);
    channel.send({
      type: 'spawn',
      cwd: sessionFolder('after'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: 'after',
    });
    channel.send({ type: 'stdin', data: toWireData(Buffer.from('still here')) });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => next.exit(), 10_000, 'the turn after the reconnect');
    expect(next.stdout()).toBe('still here');
  });

  it('gives up on a main host that stops answering (socket still open) and dials again', async () => {
    start({ ...FAST, pingIntervalMs: 100, deadAfterMs: 1_000 });
    await main.waitFor('hello');
    const silent = Date.now();
    main.silenceControl(credentials.nodeId);
    const again = await main.waitFor('auth', (e) => e.at > silent && e.verdict === 'ok', 10_000);
    expect(again.at - silent).toBeGreaterThanOrEqual(1_000);
    expect(logs.join('\n')).toMatch(/no answer from the main host for 1000 ms/);
  });

  it('backs off further each time the main side turns it away, up to the cap, and starts over once accepted', async () => {
    main.refuseAuth(true);
    start({ ...FAST, reconnectInitialMs: 80, reconnectMaxMs: 1_280 });
    await waitFor(() => main.count('auth') >= 7, 15_000, 'seven refused attempts');
    const attempts = main.events.filter((e) => e.type === 'connect').map((e) => e.at);
    const gaps = attempts.slice(1, 7).map((at, i) => at - attempts[i]);
    // 80, 160, 320, 640, 1280, 1280 ms (jitter at its top), plus the time a connection takes on a busy machine.
    const expected = [80, 160, 320, 640, 1_280, 1_280];
    gaps.forEach((gap, i) => {
      expect(gap).toBeGreaterThanOrEqual(expected[i] - 5);
      expect(gap).toBeLessThan(expected[i] + 500);
    });
    expect(logs.join('\n')).toMatch(/auth refused: refused/);

    // Once the main side accepts it, the back-off starts over: the next loss waits the first step (80 ms) again, not
    // the step it had reached (1280 ms).
    main.refuseAuth(false);
    await main.waitFor('auth', (e) => e.verdict === 'ok', 5_000);
    await main.waitFor('hello');
    await new Promise((r) => setTimeout(r, 300));
    const dropped = Date.now();
    main.dropControl(credentials.nodeId);
    const back = await main.waitFor('connect', (e) => e.at > dropped, 5_000);
    expect(back.at - dropped).toBeLessThan(900);
  });

  it('… and so does the wait after a refusal that follows', async () => {
    main.refuseAuth(true);
    const agent = start({ ...FAST, reconnectInitialMs: 80, reconnectMaxMs: 2_560 });
    await waitFor(() => main.count('auth') >= 6, 15_000, 'six refused attempts');
    main.refuseAuth(false);
    await waitFor(() => agent.status().connection === 'online', 10_000, 'the agent to be online');
    main.refuseAuth(true);
    const before = main.count('connect');
    main.dropControl(credentials.nodeId);
    await waitFor(() => main.count('connect') >= before + 2, 10_000, 'a refused attempt and the next one');
    const [refused, next] = main.events.filter((e) => e.type === 'connect').slice(before);
    expect(next.at - refused.at).toBeLessThan(1_000); // the first step (80 ms), not the one it had reached (2560 ms)
    main.refuseAuth(false);
  });

  it('… also when the main host is away and never had taken this node: no quick looks', async () => {
    main.away('cut');
    start({ ...FAST, reconnectInitialMs: 80, reconnectMaxMs: 1_280, reconnectSoonStepMs: 60 });
    const waits = () => logs.flatMap((line) => /reconnecting in (\d+) ms/.exec(line)?.[1] ?? []).map(Number);
    await waitFor(() => waits().length >= 5, 10_000, 'five waits');
    expect(waits().slice(0, 5)).toEqual([80, 160, 320, 640, 1_280]);
  });

  describe('the main host goes away and this node had been accepted by it', () => {
    const TIMING = { ...FAST, reconnectInitialMs: 100, reconnectMaxMs: 20_000, reconnectSoonStepMs: 60 };
    /** What the log says of each wait before the next attempt. */
    const waits = () => logs.flatMap((line) => /reconnecting in (\d+) ms/.exec(line)?.[1] ?? []).map(Number);
    /** An agent that was online and lost the main host, which answers like this from now on. */
    async function lost(timing: Partial<AgentTiming>, answer: string) {
      const agent = start(timing);
      await waitFor(() => agent.status().connection === 'online', 5_000, 'the agent to be online');
      main.away(answer);
      main.dropControl(credentials.nodeId);
    }

    it.each([
      '502 Bad Gateway',
      '530 Origin Down',
      'cut',
    ])('it is back within a step of the main host’s return, however long that took (meanwhile: %s)', async (answer) => {
      await lost(TIMING, answer);
      await new Promise((r) => setTimeout(r, 500));
      const file = fs.statSync(paths.state).ino;
      await new Promise((r) => setTimeout(r, 1_500)); // a back-off would look at 1.5 s, then at 3.1 s
      expect(fs.statSync(paths.state).ino).toBe(file); // not written again at each look
      expect(JSON.parse(fs.readFileSync(paths.state, 'utf8'))).toMatchObject({ connection: 'offline' });
      main.away(undefined);
      const returned = Date.now();
      const back = await main.waitFor('auth', (e) => e.at >= returned && e.verdict === 'ok', 10_000);
      expect(back.at - returned).toBeLessThan(600);
      expect(waits()).toEqual([60]); // one line, not one for each look
      const looks = main.events.filter((e) => e.type === 'connect' && e.at <= back.at).map((e) => e.at);
      const gaps = looks.slice(2).map((at, i) => at - looks[i + 1]); // from the first look after the loss on
      expect(gaps.length).toBeGreaterThan(5);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(50);
    });

    it('each loss has its own time of quick looks, also one that comes after the first one’s is over', async () => {
      const agent = start({ ...TIMING, reconnectSoonMs: 1_000 });
      await waitFor(() => agent.status().connection === 'online', 5_000, 'the agent to be online');
      main.dropControl(credentials.nodeId);
      await waitFor(() => main.count('hello') === 2, 5_000, 'the agent back');
      await waitFor(() => agent.status().connection === 'online', 5_000, 'the agent to be online again');
      await new Promise((r) => setTimeout(r, 1_200)); // the first loss is older than its time now
      main.away('cut');
      main.dropControl(credentials.nodeId);
      const before = main.count('connect');
      await new Promise((r) => setTimeout(r, 700)); // a back-off would look at 100 and 300 ms, then at 700
      expect(main.count('connect') - before).toBeGreaterThanOrEqual(5);
      expect(waits()).toEqual([60, 60]);
    });

    it('it backs off as ever once the main host stays away longer than a restart takes', async () => {
      await lost({ ...TIMING, reconnectSoonMs: 600 }, 'cut');
      await waitFor(() => waits().length >= 5, 10_000, 'four waits after that time');
      expect(waits().slice(0, 5)).toEqual([60, 100, 200, 400, 800]);
    });

    it.each([
      ['has too many handshakes', () => main.away('503 Service Unavailable')],
      ['has too many handshakes, told after the upgrade', () => main.away('busy')],
      ['takes no nodes', () => main.away('404 Not Found')],
      [
        'refuses its key',
        () => {
          main.away(undefined);
          main.refuseAuth(true);
        },
      ],
    ])('it backs off as ever when the main host is there and %s', async (_why, refuse) => {
      const agent = start(TIMING);
      await waitFor(() => agent.status().connection === 'online', 5_000, 'the agent to be online');
      refuse();
      main.dropControl(credentials.nodeId);
      await waitFor(() => waits().length >= 5, 10_000, 'four waits after a refusal');
      expect(waits().slice(0, 5)).toEqual([60, 100, 200, 400, 800]);
      main.refuseAuth(false);
    });

    // Bot review of #1768 at d774c3ff.
    it('one that takes the connection and then says nothing has refused nobody: the looks stay quick', async () => {
      // Long before silence on a connection in use counts: nobody has taken this node on this one.
      await lost({ ...TIMING, acceptWithinMs: 300, deadAfterMs: 60_000 }, 'silent');
      const before = main.count('connect');
      await new Promise((r) => setTimeout(r, 3_000)); // each look is given up after 300 ms; a back-off would make three
      expect(main.count('connect') - before).toBeGreaterThanOrEqual(5);
      expect(waits()).toEqual([60]);
      main.away(undefined);
      await waitFor(() => main.count('hello') === 2, 5_000, 'the agent back');
      await new Promise((r) => setTimeout(r, 1_000)); // one that has taken it may be silent for longer
      expect(main.count('hello')).toBe(2);
    });

    it.each([
      ['the time to take this node is over', { acceptWithinMs: 150 }],
      ['it has been silent for too long', { deadAfterMs: 150, pingIntervalMs: 50 }],
    ])('one that says goodbye has refused, also when its connection does not close until %s', async (_when, timing) => {
      await lost({ ...TIMING, ...timing }, 'bye');
      await waitFor(() => waits().length >= 4, 10_000, 'three waits after a refusal');
      expect(waits().slice(0, 4)).toEqual([60, 100, 200, 400]);
      // What it said is the reason, not that it then did not close.
      const why = logs.filter((line) => line.startsWith('control: disconnected')).slice(1);
      expect(why.length).toBeGreaterThanOrEqual(3);
      for (const line of why) expect(line).toContain('(not now)');
    });

    it('a host that refuses because it stops (503) and is gone then: the looks are quick again', async () => {
      await lost(TIMING, '503 Service Unavailable');
      await waitFor(() => waits().length >= 3, 5_000, 'two refusals');
      main.away('502 Bad Gateway');
      const gone = Date.now();
      const looks = () => main.events.filter((e) => e.type === 'connect' && e.at >= gone).length;
      await waitFor(() => looks() >= 6, 2_000, 'six quick looks');
      expect(waits()).toEqual([60, 100, 200]);
      // Back, and busy: from the first step again, not where the host before it had left it.
      main.away('503 Service Unavailable');
      await waitFor(() => waits().length >= 4, 2_000, 'the next refusal');
      expect(waits()).toEqual([60, 100, 200, 100]);
    });

    it('… and past those minutes the back-off starts at its first step, not where the refusals had left it', async () => {
      await lost({ ...TIMING, reconnectSoonMs: 1_500 }, '503 Service Unavailable');
      await waitFor(() => waits().length >= 4, 5_000, 'three refusals');
      main.away('502 Bad Gateway');
      await waitFor(() => waits().length >= 6, 10_000, 'two waits after those minutes');
      expect(waits()).toEqual([60, 100, 200, 400, 100, 200]);
    });

    // Bot review of #1768 at 798dd1c6: the last refusal's own wait can be longer than what is left of those minutes.
    it('… also when a refusal was the last thing heard in them', async () => {
      const MINUTES = 600_000;
      const now = performance.now.bind(performance);
      let passed = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + passed);
      try {
        await lost({ ...TIMING, reconnectSoonMs: MINUTES }, '503 Service Unavailable');
        await waitFor(() => waits().length >= 4, 10_000, 'three refusals');
        main.away('502 Bad Gateway');
        passed = MINUTES; // they end in the fourth wait (400)
        await waitFor(() => waits().length >= 6, 10_000, 'two waits after those minutes');
        expect(waits()).toEqual([60, 100, 200, 400, 100, 200]);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it('on stop ends every CLI through its channel at once, not by the leftover sweep', async () => {
    const agent = start({ ...FAST, killGraceMs: 1_000 });
    await main.waitFor('hello');
    const { pid, child, turn } = await startTree();
    expect(await agent.stop()).toBe(EXIT_OK);
    // The channel's executor ended the tree; the leftover sweep (which runs well after the grace) had nothing to do.
    expect(logs.join('\n')).not.toMatch(/still recorded after the grace/);
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    await waitFor(() => turn.closed(), 3_000, 'the main side to see the channel close');
    expect(createCliProcessLedger(paths.run).list()).toEqual([]);
  });

  it('ends at once — starting no CLI — a turn whose CLI was still being fetched when control was lost, and reports it', async () => {
    // A slow download, so the control connection is lost while the node is still getting the CLI.
    const slow = await startFakeRegistry({ tarballDelayMs: 1_500 });
    slow.publish(PKG, SDK, packCli(work, writeFakeClaude(path.join(root, 'slow-cli'), CLI), PKG, SDK));
    try {
      start(FAST, () => 1, slow.url);
      await main.waitFor('hello');
      const channel = await main.openChannel(credentials.nodeId, {
        sdkVersion: SDK,
        cliVersion: CLI,
        sessionKey: 'sess-fetching',
        turnId: 'f1',
      });
      const turn = watch(channel);
      channel.send({ type: 'spawn', cwd: sessionFolder('f'), args: ['tree'], env: {}, cliVersion: CLI, turnId: 'f1' });
      main.dropControl(credentials.nodeId);
      // The grace is for CLIs that run: this turn's connection closes now, and its spawn never starts one.
      await waitFor(() => turn.closed(), 5_000, 'the turn to close');
      const ended = await main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-fetching', 15_000);
      expect(ended).toMatchObject({ turnId: 'f1', cleared: true });
      await new Promise((r) => setTimeout(r, 2_000));
      expect(logs.filter((line) => /started \(pid/.test(line))).toEqual([]);
      expect(createCliProcessLedger(paths.run).list()).toEqual([]);
    } finally {
      await slow.close();
    }
  });

  it('when the node is revoked: ends every CLI, deletes the credentials and exits with the revoked code', async () => {
    const agent = start();
    await main.waitFor('hello');
    const { pid, child } = await startTree();
    main.revoke(credentials.nodeId);
    expect(await agent.done).toBe(EXIT_REVOKED);
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    expect(fs.existsSync(paths.credentials)).toBe(false);
    expect(readCredentials(paths)).toBeUndefined();
    expect(createCliProcessLedger(paths.run).list()).toEqual([]);
    // It does not come back.
    const connects = main.count('connect');
    await new Promise((r) => setTimeout(r, 500));
    expect(main.count('connect')).toBe(connects);
    expect(
      collectStatus({ paths, userHome, uid: 501, run: () => ({ status: 113, stdout: '', stderr: '' }) }),
    ).toMatchObject({
      registered: false,
      agent: { running: false, connection: 'revoked' },
    });
  });

  it('at startup ends CLIs a previous agent left running, before it connects', async () => {
    const leftover = spawn('sleep', ['81'], { detached: true, stdio: 'ignore' });
    const pid = leftover.pid as number;
    createCliProcessLedger(paths.run).record({
      runId: newRunId(),
      pid,
      startedAt: processStartTime(pid) as string,
      sessionKey: 'old',
      turnId: 'old',
      channelId: 'old',
      marker: 'marker-old',
      turnStartedAt: Date.now(),
    });
    start();
    await main.waitFor('hello');
    expect(isProcessAlive(pid)).toBe(false);
    expect(createCliProcessLedger(paths.run).list()).toEqual([]);
  });

  it('runs one agent per node home: a second one exits instead of sweeping the first one’s CLIs', async () => {
    start();
    await main.waitFor('hello');
    const { pid } = await startTree();
    const second = start();
    expect(await second.done).not.toBe(EXIT_OK);
    expect(isProcessAlive(pid)).toBe(true);
  });
});

// RN-9 (#1540, D6) — the agent from 0.4.0 on: it answers the main side's path facts with no turn running (an owner
// allowing a root, a card's owner choosing a checkout), and runs a turn in a card's chosen checkout — checked again on its
// own disk at the spawn: a link out of the allowed root is refused.
describe('RN-9 — a chosen checkout', { timeout: 60_000 }, () => {
  const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore' });

  it('answers a control path-facts with RN-5 facts, and refuses a malformed or oversized one without leaving', async () => {
    const agent = start();
    await main.waitFor('hello');
    await waitFor(() => agent.status().connection === 'online', 5_000, 'the agent to be online');
    const query = { paths: [userHome], home: true, agent: true, programs: true };
    main.sendControl(credentials.nodeId, {
      type: 'path-facts',
      id: 1,
      query: JSON.stringify(encodePathFactsQuery(query)),
    });
    const answered = await main.waitFor('path-facts-answer', (e) => e.id === 1);
    const facts = decodePathFactsAnswer(JSON.parse(answered.answer as string), query);
    expect(facts.home).toBe(userHome);
    expect(facts.paths.get(userHome)?.lstat).toMatchObject({ kind: 'directory' });
    expect(facts.agent?.home).toContain(paths.home);
    // RN-9 (review K4) — and where it runs programs from outside the sandbox (its Node.js among them).
    expect(facts.programs).toEqual(expect.arrayContaining([path.dirname(process.execPath)]));

    main.sendControl(credentials.nodeId, { type: 'path-facts', id: 2, query: 'not json' });
    await main.waitFor('path-facts-failed', (e) => e.id === 2);
    const tooMany = Object.fromEntries(
      Array.from({ length: MAX_CONTROL_PATH_FACTS_PATHS + 1 }, (_, i) => [`p${i}`, `/tmp/p${i}`]),
    );
    main.sendControl(credentials.nodeId, { type: 'path-facts', id: 3, query: JSON.stringify(tooMany) });
    await main.waitFor('path-facts-failed', (e) => e.id === 3);
    // The control connection stayed up through both refusals.
    expect(main.count('control-closed')).toBe(0);
    expect(await main.pingNode(credentials.nodeId)).toBeGreaterThanOrEqual(0);
  });

  it('runs the CLI in the chosen checkout — the card folder still made — and refuses a link out of the root', async () => {
    const allowed = path.join(root, 'src');
    const repo = path.join(allowed, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git('init', '-q', repo);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    git('init', '-q', outside);
    fs.symlinkSync(outside, path.join(allowed, 'out'));
    start();
    await main.waitFor('hello');

    const channel = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI });
    const turn = watch(channel);
    channel.send({
      type: 'spawn',
      cwd: repo,
      args: ['env'],
      env: {},
      cliVersion: CLI,
      turnId: 'co',
      checkout: { root: allowed, cardFolder: 'card-co' },
      profile: { plugins: [], uploads: [] },
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 10_000, 'the env CLI to exit');
    const report = JSON.parse(turn.stdout()) as { cwd: string };
    expect(report.cwd).toBe(repo);
    expect(fs.statSync(path.join(credentials.workRoot, 'card-co')).isDirectory()).toBe(true);

    const second = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI });
    const refused = watch(second);
    second.send({
      type: 'spawn',
      cwd: path.join(allowed, 'out'),
      args: ['env'],
      env: {},
      cliVersion: CLI,
      turnId: 'out',
      checkout: { root: allowed, cardFolder: 'card-out' },
      profile: { plugins: [], uploads: [] },
    });
    await waitFor(() => refused.exit(), 10_000, 'the refusal');
    expect(refused.frames.map((f) => f.type)).toEqual(['error', 'exit']);
    expect((refused.frames[0] as { message: string }).message).toMatch(/checkout/);
    expect(refused.stdout()).toBe('');
  });
});
