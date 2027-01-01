/**
 * #1768 — a turn that did not start on its node is started again by itself. The whole main side as it runs: `ClaudeHandler`,
 * `buildStreamOptions`, the SDK's own `query()`, the node-turn port and the remote process. Stood in: the hub's sockets
 * (one channel per question to the node), and the CLI at their other end, which answers as a script.
 *
 * The rules of the tries (pauses, a node that is away, a stop, a rollback): `src/__tests__/claude-handler.node-turn-again.test.ts`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FrameChannel } from '@soma/remote-node/channel';
import { fromWireData, type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { services } = vi.hoisted(() => ({ services: { nodeTurns: undefined as unknown } }));
vi.mock('../services', () => ({ getRemoteNodeServices: () => services }));
vi.mock('../../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../../auth/llmux-tenant-keys', () => ({
  ensureTenantKey: vi.fn(async () => ({ secret: 'owner-tenant-key-again-test', baseUrl: 'http://127.0.0.1:3456' })),
}));

import { ClaudeHandler } from '../../claude-handler';
import type { McpManager } from '../../mcp-manager';
import { setUserNodeDirectory } from '../../remote-node-placement';
import { setRemoteNodesConfig } from '../../remote-nodes-config';
import type { ConversationSession } from '../../types';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { type ChannelRequest, HubRefusedError } from '../hub';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const USER = 'U0AGAIN1768';
const KEY = 'C1768:7.7';
const SID = 'a1b2c3d4-0000-4000-8000-000000001768';
const STEER = '00000000-0000-4000-8000-000000000001';

let dataDir: string;
let handler: ClaudeHandler;
let asked: Array<{ node: RecordingChannel; request: ChannelRequest; open(): void; fail(error: Error): void }>;
let notices: number;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-turn-again-'));
  asked = [];
  notices = 0;
  const tokens = new TurnTokens();
  services.nodeTurns = createNodeTurns({
    nodes: () => ({ owner: USER, workRoot: '/Users/owner/soma-work' }),
    notifyOwner: async () => {
      notices += 1;
    },
    hub: {
      openChannel: (_nodeId, request): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        return new Promise((resolve, reject) => {
          asked.push({ node, request, open: () => resolve(main), fail: reject });
        });
      },
    },
    tokens,
    git: new GitCredentials({
      dataDir,
      authority: { mint: vi.fn(), revoke: vi.fn() } as never,
      isTurnLive: (binding) => tokens.isLive(binding),
    }),
    models: () => ['claude-opus-5-6[1m]'],
  });
  setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
  setUserNodeDirectory({
    get: (id) => ({ id, owner: USER, name: 'mac', workRoot: '/Users/owner/soma-work' }),
    ownedBy: () => [],
    isOnline: () => true,
    setSandbox: () => {
      throw new Error('unused');
    },
  });
  handler = new ClaudeHandler({
    getPluginManager: () => null,
    getServerConfiguration: async () => ({}),
    getDefaultAllowedTools: () => [],
  } as unknown as McpManager);
});
afterEach(() => {
  setUserNodeDirectory(undefined);
  setRemoteNodesConfig({ registration: false });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function until<T>(probe: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** What a CLI is told on stdin, line by line. */
function heard(node: RecordingChannel): Array<Record<string, any>> {
  const text = node.received.flatMap((frame) =>
    frame.type === 'stdin' ? [Buffer.from(fromWireData(frame.data)).toString('utf8')] : [],
  );
  return text
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
const words = (node: RecordingChannel) =>
  heard(node)
    .filter((line) => line.type === 'user')
    .map((line) => JSON.stringify(line.message.content));

/** The CLI at the node's end: its first frame comes with the turn's words, the turn opens with `open`, `answer` ends it. */
async function runCli(node: RecordingChannel) {
  const say = (line: unknown) =>
    node.send({ type: 'stdout', data: toWireData(Buffer.from(`${JSON.stringify(line)}\n`)) });
  const init = await until(
    () => heard(node).find((line) => line.type === 'control_request' && line.request.subtype === 'initialize'),
    'the initialize request',
  );
  say({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: init.request_id,
      response: { commands: [], models: [], account: {}, hook_on_failure_supported: true },
    },
  });
  const opening = await until(() => heard(node).find((line) => line.type === 'user'), 'the turn’s words');
  // In this order (measured, SDK 0.3.354): the message's own lifecycle first, then the init.
  for (const state of ['queued', 'started']) {
    say({ type: 'command_lifecycle', state, command_uuid: opening.uuid, session_id: SID });
  }
  return {
    open: () =>
      say({ type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-5-6[1m]', tools: [], uuid: STEER }),
    answer: () => {
      say({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'sent',
        num_turns: 1,
        session_id: SID,
        user_message_uuid: opening.uuid,
      });
      void until(() => node.received.some((frame) => frame.type === 'stdin-end'), 'the end of its input')
        .catch(() => undefined)
        .then(() => node.send({ type: 'exit', code: 0, signal: null, cleared: true }));
    },
  };
}

describe('a turn whose connection goes before it starts on its node', () => {
  it('is started again by itself: its own words reach the node once, and what was sent meanwhile after them', async () => {
    const session = {
      ownerId: USER,
      userId: USER,
      channelId: 'C1768',
      threadTs: '7.7',
      isActive: true,
      lastActivity: new Date(),
      model: 'claude-opus-5-6[1m]',
      sessionId: SID,
      nodePlacement: {
        nodeId: 'node_again',
        workDir: '/Users/owner/soma-work/s7',
        placedBy: USER,
        pinnedAt: 1,
        repo: 'owner/repo',
      },
    } as ConversationSession;
    const slack = { user: USER, channel: 'C1768', threadTs: '7.7' } as never;
    const stream = handler.streamQuery('post the weekly report', session, new AbortController(), dataDir, slack, KEY);
    const frames: Array<Record<string, any>> = [];
    let failed: Error | undefined;
    const over = (async () => {
      for await (const frame of stream) frames.push(frame as never);
    })().catch((error: Error) => {
      failed = error;
    });
    const steer = () => handler.steerTurn(KEY, { uuid: STEER, text: 'and add the totals' });

    const nth = (n: number, what: string) =>
      until(() => {
        if (failed) throw failed;
        return asked[n];
      }, what);
    const first = await nth(0, 'the first question to the node');
    expect(steer()).toBe(false); // it waits for its node: a try may not start
    first.fail(new HubRefusedError('channel ch_1 not opened: control connection lost', { lost: true }));

    const second = await nth(1, 'the second question to the node');
    expect(second.request.sessionKey).toBe(first.request.sessionKey);
    expect(second.request.turnId).not.toBe(first.request.turnId); // a turn of its own on the node, with its own secrets
    expect(steer()).toBe(false);
    second.open();
    const cli = await runCli(second.node);
    await until(() => frames.length > 0, 'the CLI’s first frame');
    expect(steer()).toBe(true); // the handler's row waited for this moment (#956): it is offered once, at this frame
    expect(frames.some((frame) => frame.subtype === 'init')).toBe(false);
    cli.open();
    await until(() => words(second.node).length === 2, 'the message sent meanwhile');
    cli.answer();
    await over;

    expect(failed).toBeUndefined();
    expect(frames[frames.length - 1]).toMatchObject({ type: 'result', result: 'sent' });
    expect(first.node.received).toEqual([]);
    const spawns = second.node.received.filter((frame) => frame.type === 'spawn') as SpawnFrame[];
    expect(spawns.map((spawn) => spawn.turnId)).toEqual([second.request.turnId]);
    expect(words(second.node)).toEqual([
      expect.stringContaining('post the weekly report'),
      expect.stringContaining('and add the totals'),
    ]);
    expect(asked).toHaveLength(2);
    expect(notices).toBe(0); // its owner's own turn
  }, 60_000);
});
