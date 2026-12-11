/**
 * RN-6 (#1537) — the node-turn port names each live node turn's own caller (node, session, its `rpc` on that turn's
 * connection with that turn's token): the process host asks a card's node through it, and only while the turn lives.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { RpcCallFrame, SpawnFrame } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns, type NodeRow } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const OWNER = 'U0NODEOWNER';

let dir: string;
let workRoot: string;
let tokens: TurnTokens;
let opened: RecordingChannel[];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-procs-')));
  workRoot = path.join(dir, 'soma-work');
  for (const s of ['s-a', 's-b']) fs.mkdirSync(path.join(workRoot, s), { recursive: true });
  tokens = new TurnTokens();
  opened = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function turns() {
  const rows: Record<string, NodeRow> = { node_a: { owner: OWNER, workRoot, name: 'owner-mac' } };
  return createNodeTurns({
    hub: {
      openChannel: (): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push(node);
        return Promise.resolve(main);
      },
    },
    tokens,
    git: new GitCredentials({
      dataDir: dir,
      authority: { mint: vi.fn(), revoke: vi.fn() } as never,
      isTurnLive: (b) => tokens.isLive(b),
    }),
    nodes: (id) => rows[id],
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
    notifyOwner: async () => undefined,
    record: () => undefined,
  });
}

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function start(port: ReturnType<typeof turns>, sessionKey: string, folder: string) {
  const prepared = port.prepare({
    sessionKey,
    placement: { nodeId: 'node_a', workDir: path.join(workRoot, folder), repo: 'owner/repo' },
    mainEnv: { PATH: '/usr/bin:/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/x', ANTHROPIC_API_KEY: 'k-1537' },
    speaker: OWNER,
    sessionOwner: OWNER,
  });
  const options: SpawnOptions = {
    command: '/main/claude',
    args: [],
    cwd: prepared.cwd,
    env: prepared.env,
    signal: new AbortController().signal,
  };
  return prepared.factory(options);
}

describe('each live node turn’s caller (RN-6)', () => {
  it('names the node and the session, asks on that turn’s connection with its token, and goes with the turn', async () => {
    const port = turns();
    expect(port.liveCallers()).toEqual([]);
    start(port, 'C1:a', 's-a');
    const nodeA = await waitFor(() => opened[0], 'A’s channel');
    const spawnA = (await waitFor(() => nodeA.received.find((f) => f.type === 'spawn'), 'A’s spawn')) as SpawnFrame;
    start(port, 'C1:b', 's-b');
    const nodeB = await waitFor(() => opened[1], 'B’s channel');
    await waitFor(() => nodeB.received.find((f) => f.type === 'spawn'), 'B’s spawn');
    await waitFor(() => port.liveCallers().length === 2, 'two callers');
    const callers = port.liveCallers();
    expect(callers.map((c) => [c.nodeId, c.sessionKey]).sort()).toEqual([
      ['node_a', 'C1:a'],
      ['node_a', 'C1:b'],
    ]);

    // The node of turn A answers its call; turn B's connection hears nothing.
    nodeA.onFrame((frame) => {
      if (!('ch' in frame) || frame.ch !== 'rpc' || frame.type !== 'call') return;
      const call = frame as RpcCallFrame;
      nodeA.send({ ch: 'rpc', type: 'result', id: call.id, result: { method: call.method, token: call.token } });
    });
    const a = callers.find((c) => c.sessionKey === 'C1:a');
    expect(await a?.call('processes', {})).toEqual({ method: 'processes', token: spawnA.turnToken });
    expect(nodeB.received.filter((f) => 'ch' in f && f.ch === 'rpc')).toEqual([]);

    // Turn A ends (the CLI's exit): its caller goes; B's stays.
    nodeA.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => port.liveCallers().length === 1, 'A’s caller gone');
    expect(port.liveCallers().map((c) => c.sessionKey)).toEqual(['C1:b']);
    await expect(a?.call('processes', {})).rejects.toThrow();
  });
});
