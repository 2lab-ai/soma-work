/**
 * #1534 (RN-5) — what the node-turn port checks and does before a placed card's turn reaches a real node:
 *
 * - V5.5 (required): at each spawn the placed node's owner must be the session's owner — else the turn does not start
 *   (and never runs on the main host instead).
 * - V5.6 (required, unit half): a turn someone other than the node's owner speaks in (an admin's instruction, D4) runs
 *   with the default sandbox (the owner's sandbox-off is not inherited), the owner hears who started it before the CLI
 *   starts on the node (no notice, no turn), and the main side's record keeps the instructor and the node.
 * - D7: the turn's path facts go to the node on the turn's own connection with the turn token (`path-facts`), and the
 *   answer is judged here (`workspace`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { RpcCallFrame, SpawnFrame } from '@soma/remote-node/frames';
import { answerPathFacts } from '@soma/soma-agent/path-facts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeTurnUnavailableError } from '../../agent-runtime/node-placement';
import { createNativeWriteCheck } from '../../agent-runtime/policy/native-write-boundary';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns, type NodeRow, type NodeTurnNotice, type NodeTurnRecord } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const OWNER = 'U0NODEOWNER';
const ADMIN = 'U0ADMIN0001';
const SESSION = 'work:C1:1.1';

let dir: string;
let workRoot: string;
let tokens: TurnTokens;
let git: GitCredentials;
let events: string[];
let opened: Array<{ node: RecordingChannel }>;
let rows: Record<string, NodeRow>;
let notices: NodeTurnNotice[];
let records: NodeTurnRecord[];
let notify: (notice: NodeTurnNotice) => Promise<void>;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-dispatch-')));
  workRoot = path.join(dir, 'soma-work');
  fs.mkdirSync(path.join(workRoot, 'session-1'), { recursive: true });
  tokens = new TurnTokens();
  git = new GitCredentials({
    dataDir: dir,
    authority: { mint: vi.fn(), revoke: vi.fn() } as never,
    isTurnLive: (b) => tokens.isLive(b),
  });
  events = [];
  opened = [];
  notices = [];
  records = [];
  rows = { node_a: { owner: OWNER, workRoot, name: 'owner-mac', sandboxOff: true } };
  notify = async (notice) => {
    events.push('notice');
    notices.push(notice);
  };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function nodeTurns(over: { record?: (r: NodeTurnRecord) => void } = {}) {
  return createNodeTurns({
    hub: {
      openChannel: (): Promise<FrameChannel> => {
        events.push('open-channel');
        const { main, node } = channelPair();
        opened.push({ node });
        return Promise.resolve(main);
      },
    },
    tokens,
    git,
    nodes: (id) => rows[id],
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
    notifyOwner: (notice) => notify(notice),
    record:
      over.record ??
      ((record) => {
        events.push('record');
        records.push(record);
      }),
  });
}

const MAIN_ENV = { PATH: '/usr/bin:/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/llmux', ANTHROPIC_API_KEY: 'k-1534' };
const placement = () => ({ nodeId: 'node_a', workDir: path.join(workRoot, 'session-1'), repo: 'owner/repo' });

function spawnOptions(env: Record<string, string>, cwd: string): SpawnOptions {
  return { command: '/main/claude', args: [], cwd, env, signal: new AbortController().signal };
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

describe('V5.5 — the placed node’s owner must be the session’s owner, at every spawn', () => {
  it('a session owned by someone else does not start on the node — nothing opened, nothing recorded', () => {
    const turns = nodeTurns();
    for (const sessionOwner of ['U0SOMEONE01', undefined]) {
      expect(() =>
        turns.prepare({ sessionKey: SESSION, placement: placement(), mainEnv: MAIN_ENV, speaker: OWNER, sessionOwner }),
      ).toThrow(NodeTurnUnavailableError);
    }
    expect(opened).toEqual([]);
    expect(records).toEqual([]);
  });

  it('the owner’s own card on the owner’s node starts', () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: OWNER,
      sessionOwner: OWNER,
    });
    expect(prepared.cwd).toBe('session-1');
    expect(prepared.ownerTurn).toBe(true);
  });

  it('checked again at the spawn: a node whose owner changed since does not get the turn', async () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: OWNER,
      sessionOwner: OWNER,
    });
    rows.node_a = { ...rows.node_a, owner: 'U0SOMEONE01' };
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => errors.length > 0 || child.exitCode !== null, 'the refused spawn');
    expect(opened).toEqual([]);
  });
});

describe('V5.6 — a turn someone else speaks in (an admin’s instruction)', () => {
  it('runs with the default sandbox although the owner switched it off; the owner’s own turn keeps the switch', () => {
    const turns = nodeTurns();
    const base = { sessionKey: SESSION, placement: placement(), mainEnv: MAIN_ENV, sessionOwner: OWNER };
    expect(turns.prepare({ ...base, speaker: OWNER }).sandbox).toBe('off');
    const admins = turns.prepare({ ...base, speaker: ADMIN });
    expect(admins.sandbox).toBe('on');
    expect(admins.ownerTurn).toBe(false);
  });

  it('the owner hears who started it before the node gets the turn, and the record keeps the instructor and node', async () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: ADMIN,
      sessionOwner: OWNER,
      thread: { channel: 'C1', threadTs: '1.1' },
    });
    prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    await waitFor(() => opened[0], 'the channel');
    expect(events.slice(0, 3)).toEqual(['record', 'notice', 'open-channel']);
    expect(notices).toEqual([
      expect.objectContaining({
        owner: OWNER,
        speaker: ADMIN,
        nodeId: 'node_a',
        nodeName: 'owner-mac',
        sessionKey: SESSION,
        thread: { channel: 'C1', threadTs: '1.1' },
      }),
    ]);
    expect(records).toEqual([
      expect.objectContaining({
        speaker: ADMIN,
        owner: OWNER,
        nodeId: 'node_a',
        sessionKey: SESSION,
        ownerTurn: false,
      }),
    ]);
  });

  it('a turn that asks its node again: the owner heard of it at its first try', async () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: ADMIN,
      sessionOwner: OWNER,
      ownerTold: true,
    });
    prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    await waitFor(() => opened[0], 'the channel');
    expect(events).toEqual(['record', 'open-channel']);
  });

  it('a notice that cannot be delivered: the turn never reaches the node', async () => {
    notify = async () => {
      throw new Error('slack is down');
    };
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: ADMIN,
      sessionOwner: OWNER,
    });
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => errors.length > 0 || child.exitCode !== null, 'the refused spawn');
    expect(opened).toEqual([]);
  });

  it('a record that cannot be kept: the turn does not start', () => {
    const turns = nodeTurns({
      record: () => {
        throw new Error('disk full');
      },
    });
    expect(() =>
      turns.prepare({
        sessionKey: SESSION,
        placement: placement(),
        mainEnv: MAIN_ENV,
        speaker: ADMIN,
        sessionOwner: OWNER,
      }),
    ).toThrow(NodeTurnUnavailableError);
  });

  it('the owner’s own turn is recorded and nobody is notified', async () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: OWNER,
      sessionOwner: OWNER,
    });
    prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    await waitFor(() => opened[0], 'the channel');
    expect(notices).toEqual([]);
    expect(records).toEqual([expect.objectContaining({ speaker: OWNER, ownerTurn: true })]);
  });
});

describe('D7 — the turn’s path facts ride its own connection, with its turn token', () => {
  it('the workspace asks the node `path-facts` and judges the answer here', async () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: OWNER,
      sessionOwner: OWNER,
    });
    prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'spawn')) as SpawnFrame;
    // The node: answers path-facts calls from its file system (this test's), checking the turn token.
    turn.node.onFrame((frame) => {
      if (!('ch' in frame) || frame.ch !== 'rpc' || frame.type !== 'call') return;
      const call = frame as RpcCallFrame;
      expect(call.method).toBe('path-facts');
      expect(call.token).toBe(spawn.turnToken);
      void answerPathFacts(call.params, { home: dir }).then((result) =>
        turn.node.send({ ch: 'rpc', type: 'result', id: call.id, result }),
      );
    });
    const folder = path.join(workRoot, 'session-1');
    const check = (file_path: string) =>
      prepared.workspace.judge((facts) => createNativeWriteCheck([folder], folder, facts)('Write', { file_path }));
    expect(await check(path.join(folder, 'a.txt'))).toBeNull();
    expect(await check(path.join(dir, 'outside.txt'))).toMatch(/lands outside/);
  });

  it('before the turn has a connection, or after it ended, nothing is judged allowed', async () => {
    const prepared = nodeTurns().prepare({
      sessionKey: SESSION,
      placement: placement(),
      mainEnv: MAIN_ENV,
      speaker: OWNER,
      sessionOwner: OWNER,
    });
    const folder = path.join(workRoot, 'session-1');
    expect(
      await prepared.workspace.judge((facts) =>
        createNativeWriteCheck([folder], folder, facts)('Write', { file_path: path.join(folder, 'a.txt') }),
      ),
    ).not.toBeNull();
  });
});
