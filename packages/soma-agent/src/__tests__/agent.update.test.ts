/**
 * RN-10a (#1675) — the running agent and an `update` offer (against a stand-in main host; the bundle work itself is
 * `self-update.ts`'s, stood in here): taken only with no turn live — else `update-deferred`; a turn that comes while it
 * fetches cancels it (`update-deferred`) and runs; a failure keeps this agent running (`update-failed {reason}`); once
 * the new bundle is in place the agent answers `updating` and stops with the restart code. A bundle on trial passes at
 * its first acceptance; one never accepted is rolled back at its deadline. A rollback is reported once.
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { agentAtLeast, NODE_UPDATE_AGENT_VERSION, type UpdateFrame } from '@soma/remote-node/control-frames';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type FakeMain, startFakeMain } from '../__fixtures__/fake-main';
import { type AgentSelfUpdate, type AgentTiming, type RunningAgent, startAgent } from '../agent';
import { createCliCache } from '../cli-cache';
import { newRunId } from '../cli-processes';
import type { NodeCredentials } from '../credentials';
import { EXIT_OK, EXIT_UPDATE_RESTART } from '../exit-codes';
import { type AgentPaths, agentPaths } from '../paths';
import { registerNode } from '../register';
import type { UpdateOutcome } from '../self-update';
import { AGENT_VERSION } from '../version';

const MACHINE = { os: process.platform, arch: process.arch, cores: 8, memBytes: 17_179_869_184, hostname: 'test-node' };
const FAST: Partial<AgentTiming> = {
  reconnectInitialMs: 80,
  reconnectMaxMs: 640,
  pingIntervalMs: 200,
  deadAfterMs: 5_000,
  controlLossGraceMs: 800,
  killGraceMs: 300,
};
const OFFER: UpdateFrame = { type: 'update', version: '0.5.1', sha256: 'e'.repeat(64), size: 1234 };

let root: string;
let paths: AgentPaths;
let main: FakeMain;
let credentials: NodeCredentials;
let silentRegistry: net.Server;
const hung = new Set<net.Socket>();
let registryUrl: string;
const agents: RunningAgent[] = [];
const logs: string[] = [];

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-update-')));
  const userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
  paths = agentPaths(path.join(userHome, '.soma-agent'));
  main = await startFakeMain({ tokens: ['swreg_update'] });
  credentials = await registerNode({ url: main.url, token: 'swreg_update', paths, userHome, machine: MACHINE });
  // A registry that never answers: a turn's CLI fetch hangs, so the turn stays live as long as a test needs.
  silentRegistry = net.createServer((socket) => {
    hung.add(socket);
  });
  await new Promise<void>((resolve) => silentRegistry.listen(0, '127.0.0.1', () => resolve()));
  registryUrl = `http://127.0.0.1:${(silentRegistry.address() as net.AddressInfo).port}`;
  logs.length = 0;
});

afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.stop();
  await main.close();
  for (const socket of hung) socket.destroy();
  hung.clear();
  await new Promise<void>((resolve) => silentRegistry.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

interface Double extends AgentSelfUpdate {
  readonly applied: UpdateFrame[];
  accepts: number;
  rollbacks: number;
  report?: { version: string; reason: 'boot-failed' };
}

function double(
  over: Partial<AgentSelfUpdate> = {},
  outcome: () => Promise<UpdateOutcome> = async () => ({ ok: true }),
): Double {
  const d: Double = {
    applied: [],
    accepts: 0,
    rollbacks: 0,
    apply: async (offer) => {
      d.applied.push(offer);
      return outcome();
    },
    accepted: () => {
      d.accepts += 1;
    },
    rollback: () => {
      d.rollbacks += 1;
      return true;
    },
    takeReport: () => {
      const r = d.report;
      d.report = undefined;
      return r;
    },
    ...over,
  };
  return d;
}

function start(selfUpdate?: AgentSelfUpdate): RunningAgent {
  const agent = startAgent({
    paths,
    credentials,
    cliCache: createCliCache({ dir: paths.cliCache, registry: registryUrl }),
    cliEnv: {},
    timing: FAST,
    random: () => 1,
    machine: MACHINE,
    log: (line) => logs.push(line),
    ...(selfUpdate ? { selfUpdate } : {}),
  });
  agents.push(agent);
  return agent;
}

async function online(): Promise<string> {
  const hello = await main.waitFor('hello');
  await main.pingNode(hello.nodeId);
  return hello.nodeId;
}

describe('RN-10a — the agent and an update offer', () => {
  it('is 0.5.0 or later: the first agent that updates itself', () => {
    // RN-10b (#1676) took 0.6.0 after RN-10a's 0.5.0: still an agent that updates itself.
    expect(agentAtLeast(AGENT_VERSION, NODE_UPDATE_AGENT_VERSION)).toBe(true);
    expect(NODE_UPDATE_AGENT_VERSION).toBe('0.5.0');
  });

  it('idle: the bundle is put in place, `updating` is answered, and the agent stops with the restart code', async () => {
    const d = double();
    const agent = start(d);
    const nodeId = await online();
    main.sendControl(nodeId, OFFER);
    const answer = await main.waitFor('updating');
    expect(answer).toMatchObject({ nodeId, version: '0.5.1' });
    expect(d.applied).toEqual([OFFER]);
    expect(await agent.done).toBe(EXIT_UPDATE_RESTART);
    await main.waitFor('control-closed', (e) => e.nodeId === nodeId);
  });

  it('a turn live: `update-deferred`, nothing fetched, the agent keeps running', async () => {
    const d = double();
    const agent = start(d);
    const nodeId = await online();
    const turn = await main.openChannel(nodeId, { sdkVersion: '9.9.1', cliVersion: '2.9.1' });
    main.sendControl(nodeId, OFFER);
    await main.waitFor('update-deferred');
    expect(d.applied).toEqual([]);
    expect(agent.status().connection).toBe('online');
    turn.close('test over');
  });

  it('a turn that comes while it fetches cancels it (`update-deferred`); the turn’s channel opens', async () => {
    let release: () => void = () => undefined;
    const d = double({
      apply: async (offer, signal) => {
        d.applied.push(offer);
        await new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return signal.aborted ? { ok: false, reason: 'cancelled' } : { ok: true };
      },
    });
    const agent = start(d);
    const nodeId = await online();
    main.sendControl(nodeId, OFFER);
    await new Promise((r) => setTimeout(r, 100));
    expect(d.applied).toHaveLength(1);
    const turn = await main.openChannel(nodeId, { sdkVersion: '9.9.1', cliVersion: '2.9.1' });
    await main.waitFor('update-deferred');
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(main.count('updating')).toBe(0);
    expect(agent.status().connection).toBe('online');
    turn.close('test over');
  });

  // Bot review of #1768 at a0c278dd: a turn that waits here (for a record that cannot be read) is no live turn yet.
  it.each([
    ['before it waits', true],
    ['when it has waited, one that began meanwhile', false],
  ])('a turn that waits for an earlier one cancels an update too: %s', async (_when, first) => {
    fs.mkdirSync(paths.run, { recursive: true });
    const damaged = path.join(paths.run, `turn-${newRunId()}.json`);
    fs.writeFileSync(damaged, '{"state":"spaw');
    const d = double({
      apply: async (offer, signal) => {
        d.applied.push(offer);
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { ok: false, reason: 'cancelled' };
      },
    });
    start(d);
    const nodeId = await online();
    if (first) main.sendControl(nodeId, OFFER);
    const opened = main.openChannel(nodeId, { sdkVersion: '9.9.1', cliVersion: '2.9.1' });
    opened.catch(() => undefined); // should this test end before it is opened
    if (!first) main.sendControl(nodeId, OFFER);
    await new Promise((r) => setTimeout(r, 300));
    expect(d.applied).toHaveLength(1);
    expect(main.count('channel')).toBe(0);
    expect(main.count('update-deferred')).toBe(first ? 1 : 0);
    fs.rmSync(damaged);
    (await opened).close('test over');
    await main.waitFor('update-deferred');
  });

  it('a failure: `update-failed` with its code, and this agent keeps running', async () => {
    const d = double({}, async () => ({ ok: false, reason: 'hash-mismatch' }));
    const agent = start(d);
    const nodeId = await online();
    main.sendControl(nodeId, OFFER);
    expect(await main.waitFor('update-failed')).toMatchObject({ version: '0.5.1', reason: 'hash-mismatch' });
    await new Promise((r) => setTimeout(r, 200));
    expect(agent.status().connection).toBe('online');
  });

  it('no self-update (a dev run): `update-failed {not-installed}`', async () => {
    const agent = start();
    const nodeId = await online();
    main.sendControl(nodeId, OFFER);
    expect(await main.waitFor('update-failed')).toMatchObject({ reason: 'not-installed' });
    expect(agent.status().connection).toBe('online');
  });

  it('a second offer while one is under way is not taken', async () => {
    let release: () => void = () => undefined;
    const d = double({
      apply: async (offer) => {
        d.applied.push(offer);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { ok: false, reason: 'download-failed' };
      },
    });
    start(d);
    const nodeId = await online();
    main.sendControl(nodeId, OFFER);
    main.sendControl(nodeId, OFFER);
    await new Promise((r) => setTimeout(r, 150));
    expect(d.applied).toHaveLength(1);
    release();
    await main.waitFor('update-failed');
  });
});

describe('RN-10a — a bundle on trial', () => {
  it('passes at its first acceptance; a rollback not yet reported is reported once', async () => {
    const d = double();
    d.report = { version: '0.5.1', reason: 'boot-failed' };
    start(d);
    const nodeId = await online();
    expect(await main.waitFor('update-failed')).toMatchObject({ nodeId, version: '0.5.1', reason: 'boot-failed' });
    expect(d.accepts).toBe(1);
    // A reconnect: accepted again, nothing more to report, the trial already passed.
    const hellos = main.count('hello');
    main.dropControl(nodeId);
    const deadline = Date.now() + 5_000;
    while (main.count('hello') <= hellos && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(main.count('hello')).toBeGreaterThan(hellos);
    await main.pingNode(nodeId);
    await new Promise((r) => setTimeout(r, 300));
    expect(main.count('update-failed')).toBe(1);
    expect(d.accepts).toBe(1);
  });

  it('never accepted by its deadline: the previous bundle goes back and the agent stops with the restart code', async () => {
    main.refuseAuth(true);
    const d = double({ trialDeadlineAt: Date.now() + 400 });
    const agent = start(d);
    expect(await agent.done).toBe(EXIT_UPDATE_RESTART);
    expect(d.rollbacks).toBe(1);
  });

  it('accepted in time: no rollback', async () => {
    const d = double({ trialDeadlineAt: Date.now() + 1_500 });
    const agent = start(d);
    await online();
    await new Promise((r) => setTimeout(r, 1_700));
    expect(d.rollbacks).toBe(0);
    expect(agent.status().connection).toBe('online');
    expect(await agent.stop()).toBe(EXIT_OK);
  });
});
