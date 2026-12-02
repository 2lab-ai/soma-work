/**
 * One node agent against the stand-in main host, for the agent's end-to-end tests (#1528): a registered node in a
 * scratch home, a stand-in npm registry serving the fake CLI, and helpers to open a turn and read what came back.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node';
import { type Frame, fromWireData } from '@soma/remote-node/frames';
import { type AgentProcessHooks, type AgentTiming, type RunningAgent, startAgent } from '../agent';
import { type CliCache, createCliCache } from '../cli-cache';
import type { NodeCredentials } from '../credentials';
import { nodeCliEnv } from '../node-env';
import { type AgentPaths, agentPaths } from '../paths';
import { registerNode } from '../register';
import { writeFakeClaude } from './fake-cli';
import { type FakeMain, type MainChannel, type OpenChannelRequest, startFakeMain } from './fake-main';
import { type FakeRegistry, packCli, startFakeRegistry } from './fake-registry';

export const SDK = '9.9.1';
export const CLI = '2.9.1';
export const PKG = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
export const MACHINE = {
  os: process.platform,
  arch: process.arch,
  cores: 8,
  memBytes: 17_179_869_184,
  hostname: 'test-node',
};
export const FAST: Partial<AgentTiming> = {
  reconnectInitialMs: 80,
  reconnectMaxMs: 640,
  pingIntervalMs: 200,
  deadAfterMs: 5_000,
  controlLossGraceMs: 800,
  killGraceMs: 300,
};

/** A stand-in registry serving the fake CLI (`CLI`) as the platform package for `SDK`. */
export async function startRegistryWithCli(work: string, options: { tarballDelayMs?: number } = {}) {
  const registry = await startFakeRegistry(options);
  const source = fs.mkdtempSync(path.join(work, 'cli-src-'));
  registry.publish(PKG, SDK, packCli(work, writeFakeClaude(source, CLI), PKG, SDK));
  return registry;
}

export async function waitFor<T>(probe: () => T | undefined | false, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export interface Turn {
  readonly frames: Frame[];
  stdout(): string;
  stdoutBytes(): number;
  exit(): Extract<Frame, { type: 'exit' }> | undefined;
  closed(): boolean;
}

export function watch(channel: FrameChannel): Turn {
  const frames: Frame[] = [];
  let closed = false;
  let bytes = 0;
  channel.onFrame((frame) => {
    if (frame.type === 'stdout') {
      bytes += fromWireData(frame.data).length;
      // Big outputs are counted, not kept.
      if (bytes > 1024 * 1024) return;
    }
    frames.push(frame);
  });
  channel.onClose(() => {
    closed = true;
  });
  return {
    frames,
    stdout: () =>
      Buffer.concat(frames.flatMap((f) => (f.type === 'stdout' ? [fromWireData(f.data)] : []))).toString('utf8'),
    stdoutBytes: () => bytes,
    exit: () => frames.find((f): f is Extract<Frame, { type: 'exit' }> => f.type === 'exit'),
    closed: () => closed,
  };
}

export interface AgentHarness {
  readonly root: string;
  readonly userHome: string;
  readonly paths: AgentPaths;
  readonly main: FakeMain;
  readonly credentials: NodeCredentials;
  readonly logs: string[];
  start(options?: {
    timing?: Partial<AgentTiming>;
    random?: () => number;
    registryUrl?: string;
    processes?: AgentProcessHooks;
    /** Replaces the CLI cache (a test that holds the fetch). */
    cliCache?: CliCache;
  }): RunningAgent;
  /** Open a turn's data connection; resolves with the main side's end and a recorder of what came back. */
  turn(request?: Partial<OpenChannelRequest>): Promise<{ channel: MainChannel; turn: Turn }>;
  close(): Promise<void>;
}

export async function createAgentHarness(
  work: string,
  registry: FakeRegistry,
  options: { agentHome?: (userHome: string) => string } = {},
): Promise<AgentHarness> {
  const root = fs.mkdtempSync(path.join(work, 'case-'));
  const userHome = path.join(root, 'home');
  fs.mkdirSync(userHome);
  const paths = agentPaths(options.agentHome?.(userHome) ?? path.join(userHome, '.soma-agent'));
  const main = await startFakeMain({ tokens: ['swreg_harness'] });
  const credentials = await registerNode({ url: main.url, token: 'swreg_harness', paths, userHome, machine: MACHINE });
  const logs: string[] = [];
  const agents: RunningAgent[] = [];
  return {
    root,
    userHome,
    paths,
    main,
    credentials,
    logs,
    start(startOptions = {}) {
      const agent = startAgent({
        paths,
        credentials,
        cliCache:
          startOptions.cliCache ??
          createCliCache({ dir: paths.cliCache, registry: startOptions.registryUrl ?? registry.url }),
        cliEnv: nodeCliEnv({ PATH: process.env.PATH, HOME: userHome }, {}),
        timing: startOptions.timing ?? FAST,
        random: startOptions.random ?? (() => 1),
        machine: MACHINE,
        processes: startOptions.processes,
        log: (line) => logs.push(line),
      });
      agents.push(agent);
      return agent;
    },
    async turn(request = {}) {
      const channel = await main.openChannel(credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI, ...request });
      return { channel, turn: watch(channel) };
    },
    async close() {
      for (const agent of agents.splice(0)) await agent.stop();
      await main.close();
    },
  };
}
