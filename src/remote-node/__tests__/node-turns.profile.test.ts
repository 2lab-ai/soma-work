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
import { layOutPluginBundle, packPluginBundle } from '@soma/remote-node/plugin-bundle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeTurnUnavailableError } from '../../agent-runtime/node-placement';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns, type NodeRow, uploadIo } from '../node-turns';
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

  it('main parity: the owner’s main sandbox-off setting turns the node’s sandbox off too — on the owner’s own turn only', () => {
    const sandbox = (speaker: string | undefined, speakerSandboxOff: boolean | undefined) =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
        speaker,
        ...(speakerSandboxOff === undefined ? {} : { speakerSandboxOff }),
      }).sandbox;
    // The node's own switch is on (absent): the speaker's main setting decides.
    expect(sandbox(OWNER, true)).toBe('off');
    expect(sandbox(OWNER, false)).toBe('on');
    expect(sandbox(OWNER, undefined)).toBe('on');
    // R16: another speaker's main setting never reaches the owner's node, and a turn nobody known said is nobody's.
    expect(sandbox(ADMIN, true)).toBe('on');
    expect(sandbox(undefined, true)).toBe('on');
    // The node's switch still turns it off on its own (main setting on).
    rows.node_a = { ...rows.node_a, sandboxOff: true };
    expect(sandbox(OWNER, false)).toBe('off');
    expect(sandbox(ADMIN, false)).toBe('on');
  });

  it('review R1 of #1553: only the owner’s own turn is the owner’s — a turn with no known speaker is not (P2: its network too)', () => {
    const ownerTurn = (speaker: string | undefined) =>
      nodeTurns().prepare({
        sessionOwner: OWNER,
        sessionKey: SESSION,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
        speaker,
      }).ownerTurn;
    expect(ownerTurn(OWNER)).toBe(true);
    expect(ownerTurn(ADMIN)).toBe(false);
    expect(ownerTurn(undefined)).toBe(false);
  });

  it('review R1 of #1553: a plugin whose MCP servers are off here is named so in the profile — the node loads it without them', async () => {
    const dirA = plugin('alpha');
    const dirB = plugin('beta');
    const { spawn } = await start({ pluginDirs: [dirA, dirB], mcpOffPluginDirs: [dirB] });
    const hashA = packPluginBundle(dirA).hash;
    const hashB = packPluginBundle(dirB).hash;
    expect(spawn.profile?.plugins).toEqual([hashA, hashB]);
    expect(spawn.profile?.noMcp).toEqual([hashB]);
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

  it('a bundle’s index says which files it holds — in pieces, to this turn only', async () => {
    const dirA = plugin('alpha');
    const { hash, bytes } = packPluginBundle(dirA);
    const { spawn, turn } = await start({ pluginDirs: [dirA] });
    const token = spawn.turnToken as string;
    const pieces: Buffer[] = [];
    let size = Number.POSITIVE_INFINITY;
    for (let at = 0, id = 1; at < size; id++) {
      const answer = await profileRead(
        turn,
        token,
        { kind: 'plugin-index', id: hash, offset: `${at}`, length: '50' },
        id,
      );
      expect(answer.type).toBe('result');
      const { result } = answer as Extract<RpcFrame, { type: 'result' }>;
      size = Number(result.size);
      pieces.push(fromWireData(result.data));
      at += 50;
    }
    const layout = layOutPluginBundle(Buffer.concat(pieces));
    expect(layout.bytes.length).toBe(bytes.length);
    for (const { at, n } of layout.files) bytes.copy(layout.bytes, at, at, at + n);
    expect(layout.bytes.equals(bytes)).toBe(true);
    const ask = (t: string, id: string, n: number) =>
      profileRead(turn, t, { kind: 'plugin-index', id, offset: '0', length: '1' }, n);
    expect((await ask('swtt_wrong', hash, 900)).type).toBe('fail');
    expect((await ask(token, 'b'.repeat(64), 901)).type).toBe('fail');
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

  it('review R1 of #1553: a 50 MiB upload is read once — piece by piece from one open file, no whole read per piece', async () => {
    const size = 50 * 1024 * 1024;
    const file = path.join(dir, 'slack-file-big.bin');
    fs.writeFileSync(file, Buffer.alloc(size, 7));
    let bytesRead = 0;
    let opens = 0;
    let closes = 0;
    const { open: realOpen, read: realRead, close: realClose } = uploadIo;
    const open = vi.spyOn(uploadIo, 'open').mockImplementation(async (...args) => {
      opens++;
      return realOpen(...args);
    });
    const read = vi.spyOn(uploadIo, 'read').mockImplementation(async (...args) => {
      const n = await realRead(...args);
      bytesRead += n;
      return n;
    });
    const close = vi.spyOn(uploadIo, 'close').mockImplementation(async (fd) => {
      closes++;
      return realClose(fd);
    });
    try {
      const { spawn, turn } = await start({ uploads: [{ source: file, target: 'uploads/big.bin', size }] });
      const [offer] = spawn.profile?.uploads ?? [];
      const token = spawn.turnToken as string;
      let received = 0;
      let id = 100;
      while (received < size) {
        const answer = await profileRead(
          turn,
          token,
          {
            kind: 'upload',
            id: offer.id,
            offset: String(received),
            length: '65536',
          },
          id++,
        );
        expect(answer.type).toBe('result');
        received += fromWireData((answer as Extract<RpcFrame, { type: 'result' }>).result.data).length;
      }
      expect(received).toBe(size);
      // One open file for the whole turn, read once over: no whole read per piece (that would be 800 × 50 MiB).
      expect(opens).toBe(1);
      expect(bytesRead).toBe(size);
      // The turn's end lets go of it.
      turn.node.close('done');
      await waitFor(() => closes === 1, 'the upload closed');
    } finally {
      open.mockRestore();
      read.mockRestore();
      close.mockRestore();
    }
  }, 120_000);

  it('review R1 of #1553: a read that fails tells the node a code, never a main path', async () => {
    const file = path.join(dir, 'slack-file-gone.png');
    fs.writeFileSync(file, 'PNG!');
    const { spawn, turn } = await start({ uploads: [{ source: file, target: 'uploads/gone.png', size: 4 }] });
    fs.rmSync(file);
    const [offer] = spawn.profile?.uploads ?? [];
    const answer = await profileRead(turn, spawn.turnToken as string, {
      kind: 'upload',
      id: offer.id,
      offset: '0',
      length: '65536',
    });
    expect(answer.type).toBe('fail');
    const message = (answer as Extract<RpcFrame, { type: 'fail' }>).message;
    expect(message).not.toContain(dir);
    expect(message).not.toContain('slack-file-gone');
    expect(message).toMatch(/upload/);
  });
});
