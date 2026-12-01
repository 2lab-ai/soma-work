/**
 * #1533 (RN-4c) — the node profile, main side: the turn's folder goes relative to the node's work root (carried from
 * #1545 a — a main side whose HOME is spelled like the node's refused every spawn), the plugins by content hash with
 * their bytes served to that turn only (`profile-read`), the uploads likewise, and the sandbox decided from the node's
 * registry row: on unless the owner switched it off AND the turn is the owner's own (an admin's turn on the card
 * gets the default — D3 · D4 · R16).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import { fromWireData, type RpcFrame, type SpawnFrame } from '@soma/remote-node/frames';
import { packPluginBundle } from '@soma/remote-node/plugin-bundle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeTurnUnavailableError } from '../../agent-runtime/node-placement';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns, type NodeRow } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const OWNER = 'U0NODEOWNER';
const ADMIN = 'U0ADMIN0001';
/** The node's home — and, for the carried #1545 a, the main side's HOME too: the same string on both machines. */
const SHARED_HOME = '/Users/owner';
const WORK_ROOT = `${SHARED_HOME}/soma-work`;
const PLACEMENT = { nodeId: 'node_a', workDir: `${WORK_ROOT}/session-1`, repo: 'owner/repo' };
const SESSION = 'work:C1:1.1';

let dir: string;
let tokens: TurnTokens;
let git: GitCredentials;
let opened: Array<{ request: { sessionKey: string; turnId: string }; node: RecordingChannel }>;
let rows: Record<string, NodeRow>;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-profile-')));
  tokens = new TurnTokens();
  git = new GitCredentials({
    dataDir: dir,
    authority: { mint: vi.fn(), revoke: vi.fn() } as never,
    isTurnLive: (b) => tokens.isLive(b),
  });
  opened = [];
  rows = { node_a: { owner: OWNER, workRoot: WORK_ROOT } };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function nodeTurns() {
  return createNodeTurns({
    hub: {
      openChannel: (_nodeId: string, request: { sessionKey: string; turnId: string }): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push({ request, node });
        return Promise.resolve(main);
      },
    },
    tokens,
    git,
    nodes: (id) => rows[id],
    notifyOwner: async () => undefined,
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
  });
}

const MAIN_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: SHARED_HOME,
  DATA_DIR: '/main/data',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/llmux',
  ANTHROPIC_API_KEY: 'owner-tenant-key-1533',
};

function spawnOptions(env: Record<string, string>, cwd: string): SpawnOptions {
  return { command: '/main/claude', args: ['--model', 'm'], cwd, env, signal: new AbortController().signal };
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

function plugin(name: string): string {
  const root = path.join(dir, 'main-plugins', name);
  fs.mkdirSync(path.join(root, 'skills', name), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', name, 'SKILL.md'), `# ${name}\n`);
  return root;
}

async function start(extra: Record<string, unknown> = {}) {
  const prepared = nodeTurns().prepare({
    sessionOwner: OWNER,
    sessionKey: SESSION,
    placement: PLACEMENT,
    mainEnv: MAIN_ENV,
    speaker: OWNER,
    ...extra,
  });
  const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
  const errors: Error[] = [];
  child.on('error', (error: Error) => errors.push(error));
  const turn = await waitFor(() => opened[0], 'the channel');
  const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'the spawn')) as SpawnFrame;
  return { prepared, turn, spawn, errors };
}

/** The node's `profile-read` call on the turn's connection, and the main side's answer. */
async function profileRead(
  turn: { node: RecordingChannel },
  token: string,
  params: Record<string, string>,
  id = 1,
): Promise<RpcFrame> {
  turn.node.send({ ch: 'rpc', type: 'call', id, method: 'profile-read', token, params });
  return waitFor(
    () =>
      turn.node.received.find((f) => 'ch' in f && f.ch === 'rpc' && f.type !== 'call' && f.id === id) as
        | RpcFrame
        | undefined,
    'the answer',
  );
}

describe('node turns — the node profile (main side)', () => {
  it('carried #1545 a: with the main HOME spelled like the node’s, the spawn goes — its folder relative to the work root', async () => {
    const { spawn, errors, prepared } = await start();
    expect(prepared.cwd).toBe('session-1');
    expect(spawn.cwd).toBe('session-1');
    expect(JSON.stringify(spawn)).not.toContain(SHARED_HOME);
    expect(errors).toEqual([]);
  });

  it('a placement outside the node’s work root, or on a node not in the registry, does not start', () => {
    expect(() =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: { ...PLACEMENT, workDir: `${SHARED_HOME}/elsewhere/session-1` },
        mainEnv: MAIN_ENV,
      }),
    ).toThrow(NodeTurnUnavailableError);
    expect(() =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: { ...PLACEMENT, workDir: WORK_ROOT },
        mainEnv: MAIN_ENV,
      }),
    ).toThrow(NodeTurnUnavailableError);
    expect(() =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: { ...PLACEMENT, nodeId: 'node_x' },
        mainEnv: MAIN_ENV,
      }),
    ).toThrow(NodeTurnUnavailableError);
    rows.node_a = { ...rows.node_a, revokedAt: '2026-12-01T00:00:00Z' };
    expect(() =>
      nodeTurns().prepare({ sessionOwner: OWNER, sessionKey: SESSION, placement: PLACEMENT, mainEnv: MAIN_ENV }),
    ).toThrow(NodeTurnUnavailableError);
  });

  it('D3 · R16: the sandbox is on, off only for the owner’s own turn when the owner switched it off', () => {
    const sandbox = (speaker: string | undefined) =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
        speaker,
      }).sandbox;
    expect(sandbox(OWNER)).toBe('on');
    rows.node_a = { ...rows.node_a, sandboxOff: true };
    expect(sandbox(OWNER)).toBe('off');
    // An admin's instruction on the owner's card (D4): the default profile, not the owner's switch.
    expect(sandbox(ADMIN)).toBe('on');
    expect(sandbox(undefined)).toBe('on');
  });

  it('the plugins go by content hash, their bytes to this turn only, and no main path crosses', async () => {
    const dirA = plugin('alpha');
    const hash = packPluginBundle(dirA).hash;
    const { spawn, turn } = await start({ pluginDirs: [dirA] });
    expect(spawn.profile).toEqual({ plugins: [hash], uploads: [] });
    expect(JSON.stringify(spawn)).not.toContain(dir);
    const token = spawn.turnToken as string;
    const answer = await profileRead(turn, token, { kind: 'plugin', id: hash, offset: '0', length: '65536' });
    expect(answer.type).toBe('result');
    const result = (answer as Extract<RpcFrame, { type: 'result' }>).result;
    expect(fromWireData(result.data).equals(packPluginBundle(dirA).bytes)).toBe(true);
    expect(Number(result.size)).toBe(packPluginBundle(dirA).bytes.length);
    // Another turn's token, or a bundle this turn was not given: refused.
    expect(
      (await profileRead(turn, 'swtt_wrong', { kind: 'plugin', id: hash, offset: '0', length: '1' }, 2)).type,
    ).toBe('fail');
    expect(
      (await profileRead(turn, token, { kind: 'plugin', id: 'b'.repeat(64), offset: '0', length: '1' }, 3)).type,
    ).toBe('fail');
  });

  it('a plugin that cannot be bundled refuses the turn — never a turn without its plugins', () => {
    expect(() =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
        pluginDirs: [path.join(dir, 'no-such-plugin')],
      }),
    ).toThrow(NodeTurnUnavailableError);
  });

  it('V4c.2: an upload is offered to the turn by id, placed in its folder, and read from the main copy', async () => {
    const file = path.join(dir, 'slack-file-1-shot.png');
    fs.writeFileSync(file, 'PNG!');
    const { spawn, turn } = await start({
      uploads: [{ source: file, target: 'uploads/slack-file-1-shot.png', size: 4 }],
    });
    const [offer] = spawn.profile?.uploads ?? [];
    expect(offer).toMatchObject({ path: 'uploads/slack-file-1-shot.png', size: 4 });
    expect(JSON.stringify(spawn)).not.toContain(dir);
    const answer = await profileRead(turn, spawn.turnToken as string, {
      kind: 'upload',
      id: offer.id,
      offset: '0',
      length: '65536',
    });
    expect(fromWireData((answer as Extract<RpcFrame, { type: 'result' }>).result.data).toString()).toBe('PNG!');
  });
});
