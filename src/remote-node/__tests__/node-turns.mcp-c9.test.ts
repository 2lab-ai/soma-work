/**
 * C9 for the `mcp` channel (#1532, .prd/42 §3 — the PR that adds a channel to the turn's connection tests its answer
 * time while the same turn's stdout is backed up), on a real WebSocket data connection: the main side's channel is a
 * `ws` client socket, the node's end the server socket, every frame through the real `webSocketFrameChannel`. The node
 * sends the turn's stdout (several MiB) that nobody on the main side reads, then a relayed `tools/call`: its answer comes
 * within {@link ANSWER_LIMIT_MS}, and the unread stdout stays held (the main side asked the node to pause).
 */
import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import { type Frame, type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { webSocketFrameChannel } from '@soma/remote-node/websocket-channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { evaluateToolPolicy } from '../../agent-runtime/policy/tool-policy';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

/** The answer bound for an `mcp` call behind backed-up stdout on the same connection (ms). */
const ANSWER_LIMIT_MS = 5_000;
const PIECE = 64 * 1024;
const PIECES = 160; // 10 MiB of stdout nobody reads

let wss: WebSocketServer;
let dataDir: string;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-c9-'));
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
});

afterEach(async () => {
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('C9 — an mcp answer behind the same turn’s backed-up stdout, on a real WebSocket data connection', () => {
  it('answers a relayed tools/call within the bound while MiB of stdout wait unread', async () => {
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const nodeEnd = new Promise<FrameChannel & { received: Frame[] }>((resolve) =>
      wss.once('connection', (socket) => {
        const channel = webSocketFrameChannel(socket);
        const received: Frame[] = [];
        channel.onFrame((frame) => received.push(frame));
        resolve(Object.assign(channel, { received }));
      }),
    );
    const tokens = new TurnTokens();
    let ran = 0;
    const turns = createNodeTurns({
      nodes: () => ({ owner: 'U0OWNER', workRoot: '/Users/owner/soma-work' }),
      notifyOwner: async () => undefined,
      hub: { openChannel: async () => webSocketFrameChannel(new WebSocket(url)) },
      tokens,
      git: new GitCredentials({
        dataDir,
        authority: { mint: vi.fn(), revoke: vi.fn() } as never,
        isTurnLive: () => true,
      }),
      cliVersion: '2.1.321',
      sdkVersion: '0.3.1',
      models: () => ['claude-sonnet-4-5'],
      connectRelay: () => async () => ({
        listTools: async () => [{ name: 'run' }],
        callTool: async () => {
          ran += 1;
          return { content: [{ type: 'text', text: 'ran' }] };
        },
        close: async () => undefined,
      }),
    });
    const prepared = turns.prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: 'work:C9:1.1',
      placement: { nodeId: 'node_c9', workDir: '/Users/owner/soma-work/c9' },
      mainEnv: {
        PATH: '/usr/bin:/bin',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
        ANTHROPIC_API_KEY: 'owner-tenant-key-c9',
      },
      mcpServers: { tracker: { command: 'node', args: ['tracker.js'], env: { TRACKER_TOKEN: 'tracker-token-c9' } } },
      policy: (tool, input, stage) =>
        evaluateToolPolicy(tool, input, {
          user: 'U0OWNER',
          isAdmin: false,
          mode: 'bypass',
          aborted: false,
          isDangerousRuleDisabled: () => false,
          checkMcpToolPermission: () => null,
          checkEnvSkillPermission: () => null,
          checkEnvPluginMcpPermission: () => null,
          nodeTurn: { nodeId: 'node_c9', stage },
        }),
    });
    const relayId = (prepared.mcpServers.tracker as { args: string[] }).args.slice(-1)[0];
    const options: SpawnOptions = {
      command: 'claude',
      args: ['--output-format', 'stream-json'],
      cwd: '/Users/owner/soma-work/c9',
      env: prepared.env,
      signal: new AbortController().signal,
    };
    const child = prepared.factory(options) as unknown as {
      stdout: NodeJS.ReadableStream & { readableLength: number };
    };
    const node = await nodeEnd;
    const until = async (probe: () => boolean, what: string, ms = 20_000) => {
      const deadline = Date.now() + ms;
      while (!probe()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    await until(() => node.received.some((f) => f.type === 'spawn'), 'the spawn frame');
    const token = (node.received.find((f) => f.type === 'spawn') as SpawnFrame).turnToken as string;
    // The relay's server is up (as after the CLI's tools/list), and the hook cleared the call.
    prepared.clearances.clear('mcp__tracker__run', { n: 1 });

    const piece = toWireData(Buffer.alloc(PIECE, 0x61));
    for (let i = 0; i < PIECES; i += 1) node.send({ type: 'stdout', data: piece });
    const asked = Date.now();
    node.send({
      ch: 'mcp',
      type: 'request',
      id: 1,
      relayId,
      token,
      message: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run', arguments: { n: 1 } },
      }),
    });
    await until(() => node.received.some((f) => 'ch' in f && f.ch === 'mcp'), 'the mcp answer', 60_000);
    const answeredInMs = Date.now() - asked;
    const answer = node.received.find((f) => 'ch' in f && f.ch === 'mcp') as { message: string };
    expect(JSON.parse(answer.message).result).toEqual({ content: [{ type: 'text', text: 'ran' }] });
    expect(ran).toBe(1);
    // Nobody read the stdout: it is held here, and the node was asked to pause.
    await until(() => node.received.some((f) => f.type === 'flow' && f.state === 'pause'), 'the pause');
    expect(child.stdout.readableLength).toBeGreaterThan(0);
    expect(answeredInMs).toBeLessThan(ANSWER_LIMIT_MS);
    console.log(
      `[rn4b-receipt] C9 (real WebSocket): mcp tools/call answered in ${answeredInMs} ms behind ${(PIECE * PIECES) / 1024 / 1024} MiB of unread stdout`,
    );
    node.close('done');
  }, 120_000);
});
