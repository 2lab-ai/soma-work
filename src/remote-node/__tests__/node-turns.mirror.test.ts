/**
 * RN-8 (#1539) — a node turn's conversation mirror, main side (`node-turns.ts`): the spawn says what the main side
 * holds of the session it resumes (`spawn.mirror`) only when the node's agent mirrors (its hello's version) and the
 * mirror is installed (both switches); the turn's `mirror` frames reach its own record, and its end (`exit`, or the
 * connection's close) judges it — never the control `turn-ended`, which may come before the node's seal. An older
 * agent is never sent a spawn it cannot decode; the session it resumes is no longer proven. Without the mirror
 * installed, the spawn is as before.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import { NODE_MIRROR_AGENT_VERSION } from '@soma/remote-node/control-frames';
import { type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { type ConversationMirror, createConversationMirror } from '../conversation-mirror';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const OWNER = 'U0NODEOWNER';
const WORK_ROOT = '/Users/owner/soma-work';
const PLACEMENT = { nodeId: 'node_a', workDir: `${WORK_ROOT}/card-1` };
const SESSION = 'work:C1:1.1';
const SID = '0f1e2d3c-4b5a-4968-8776-655443322110';

let dir: string;
let tokens: TurnTokens;
let git: GitCredentials;
let mirror: ConversationMirror;
let opened: Array<{ node: RecordingChannel; main: RecordingChannel }>;
let agentVersion: string | undefined;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-mirror-')));
  tokens = new TurnTokens();
  git = new GitCredentials({
    dataDir: dir,
    authority: { mint: vi.fn(), revoke: vi.fn() } as never,
    isTurnLive: (b) => tokens.isLive(b),
  });
  mirror = createConversationMirror({ dataDir: dir });
  opened = [];
  agentVersion = NODE_MIRROR_AGENT_VERSION;
});
afterEach(() => {
  git.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function nodeTurns(withMirror = true) {
  return createNodeTurns({
    hub: {
      openChannel: (): Promise<FrameChannel> => {
        const pair = channelPair();
        opened.push(pair);
        return Promise.resolve(pair.main);
      },
    },
    tokens,
    git,
    nodes: () => ({ owner: OWNER, workRoot: WORK_ROOT }),
    notifyOwner: async () => undefined,
    cliVersion: '2.1.321',
    sdkVersion: '0.3.321',
    models: () => ['m'],
    agentVersion: () => agentVersion,
    ...(withMirror ? { mirror: () => mirror } : {}),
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

async function spawnTurn(args: string[], withMirror = true) {
  const before = opened.length;
  const turns = nodeTurns(withMirror);
  const prepared = turns.prepare({
    sessionOwner: OWNER,
    sessionKey: SESSION,
    placement: PLACEMENT,
    mainEnv: { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/x', ANTHROPIC_API_KEY: 'owner-key-1539' },
    speaker: OWNER,
  });
  const options: SpawnOptions = {
    command: '/main/claude',
    args,
    cwd: prepared.cwd,
    env: prepared.env,
    signal: new AbortController().signal,
  };
  const child = prepared.factory(options);
  const errors: Error[] = [];
  child.on('error', (error: Error) => errors.push(error));
  const pair = await waitFor(() => opened.length > before && opened[opened.length - 1], 'the channel');
  const spawn = (await waitFor(() => pair.node.received.find((f) => f.type === 'spawn'), 'the spawn')) as SpawnFrame;
  return { turns, pair, spawn, child, errors };
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('RN-8 — a node turn’s conversation mirror (main side)', () => {
  it('a mirroring agent: the spawn asks for the mirror, the frames reach the record, the exit proves it', async () => {
    const { pair, spawn } = await spawnTurn(['--print']);
    expect(spawn.mirror).toEqual({ held: [] });
    const text = '{"type":"user"}\n';
    pair.node.send({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}.jsonl`,
      offset: 0,
      data: toWireData(Buffer.from(text)),
    });
    pair.node.send({
      ch: 'mirror',
      type: 'seal',
      files: [{ file: `${SID}.jsonl`, size: text.length, sha256: sha(text) }],
    });
    pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete, 'the mirror proven');
  });

  it('the control `turn-ended` before the seal does not judge it: the seal that follows still counts', async () => {
    const { turns, pair, spawn } = await spawnTurn(['--print']);
    expect(spawn.mirror).toBeDefined();
    const text = 'x\n';
    pair.node.send({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}.jsonl`,
      offset: 0,
      data: toWireData(Buffer.from(text)),
    });
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete === false, 'the record running');
    turns.endTurn({ nodeId: PLACEMENT.nodeId, sessionKey: SESSION, turnId: spawn.turnId });
    pair.node.send({ ch: 'mirror', type: 'seal', files: [{ file: `${SID}.jsonl`, size: 2, sha256: sha(text) }] });
    pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete, 'the mirror proven');
  });

  it('a connection that closes before the seal leaves the session it resumes unproven', async () => {
    const first = await spawnTurn(['--print']);
    first.pair.node.send({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}.jsonl`,
      offset: 0,
      data: toWireData(Buffer.from('a\n')),
    });
    first.pair.node.send({
      ch: 'mirror',
      type: 'seal',
      files: [{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }],
    });
    first.pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete, 'proven');
    const second = await spawnTurn([`--resume=${SID}`]);
    expect(second.spawn.mirror).toEqual({ held: [{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }] });
    second.pair.node.close('lost');
    await waitFor(
      () => (mirror.proven(PLACEMENT.nodeId, SID) as { reason?: string }).reason?.includes('sealed'),
      'unproven with its reason',
    );
  });

  it('an agent before RN-8 is never sent `mirror`; the session it resumes is no longer proven', async () => {
    const first = await spawnTurn(['--print']);
    first.pair.node.send({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}.jsonl`,
      offset: 0,
      data: toWireData(Buffer.from('a\n')),
    });
    first.pair.node.send({
      ch: 'mirror',
      type: 'seal',
      files: [{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }],
    });
    first.pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete, 'proven');
    // 0.1.x · 0.2.x (and a 0.3.0 prerelease) decode a spawn that carries `mirror` as a protocol error: never sent one.
    for (const old of ['0.1.0', '0.1.1', '0.2.0', '0.2.9', '0.3.0-rc.1', undefined]) {
      agentVersion = old;
      const { spawn, errors } = await spawnTurn([`--resume=${SID}`]);
      expect(spawn.mirror, String(old)).toBeUndefined();
      expect(errors).toEqual([]);
      expect(mirror.proven(PLACEMENT.nodeId, SID)).toMatchObject({
        complete: false,
        reason: expect.stringMatching(/agent/),
      });
    }
  });

  it('a connection the hub never opened (the node offline): the session it resumes stays proven', async () => {
    const first = await spawnTurn(['--print']);
    first.pair.node.send({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}.jsonl`,
      offset: 0,
      data: toWireData(Buffer.from('a\n')),
    });
    first.pair.node.send({
      ch: 'mirror',
      type: 'seal',
      files: [{ file: `${SID}.jsonl`, size: 2, sha256: sha('a\n') }],
    });
    first.pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete, 'proven');
    const turns = createNodeTurns({
      hub: { openChannel: () => Promise.reject(Object.assign(new Error('node offline'), { offline: true })) },
      tokens,
      git,
      nodes: () => ({ owner: OWNER, workRoot: WORK_ROOT }),
      notifyOwner: async () => undefined,
      cliVersion: '2.1.321',
      sdkVersion: '0.3.321',
      models: () => ['m'],
      agentVersion: () => agentVersion,
      mirror: () => mirror,
    });
    const prepared = turns.prepare({
      sessionOwner: OWNER,
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/x', ANTHROPIC_API_KEY: 'owner-key-1539' },
      speaker: OWNER,
    });
    const child = prepared.factory({
      command: '/main/claude',
      args: [`--resume=${SID}`],
      cwd: prepared.cwd,
      env: prepared.env,
      signal: new AbortController().signal,
    });
    child.on('error', () => undefined);
    await new Promise((resolve) => child.on('exit', resolve));
    await waitFor(() => mirror.proven(PLACEMENT.nodeId, SID).complete, 'proven again');
  });

  it('N3 — the spawn waits for the previous turn’s judgment: it says the sealed copy is held', async () => {
    const first = await spawnTurn(['--print']);
    const text = 'y'.repeat(150_000);
    for (let at = 0; at < text.length; at += 65_536) {
      first.pair.node.send({
        ch: 'mirror',
        type: 'piece',
        file: `${SID}.jsonl`,
        offset: at,
        data: toWireData(Buffer.from(text.slice(at, at + 65_536))),
      });
    }
    first.pair.node.send({
      ch: 'mirror',
      type: 'seal',
      files: [{ file: `${SID}.jsonl`, size: text.length, sha256: sha(text) }],
    });
    const exited = new Promise((resolve) => first.child.on('exit', resolve));
    first.pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await exited;
    // Its frames are all in; its judgment (hashing the copy) is still under way. The next turn's spawn is built now.
    expect(mirror.proven(PLACEMENT.nodeId, SID).complete).toBe(false);
    const second = await spawnTurn([`--resume=${SID}`]);
    expect(second.spawn.mirror).toEqual({ held: [{ file: `${SID}.jsonl`, size: text.length, sha256: sha(text) }] });
  });

  it('an agent downgraded while the connection opens: no spawn reaches it, the turn fails (it does not hang)', async () => {
    let release: (channel: FrameChannel) => void = () => undefined;
    const turns = createNodeTurns({
      hub: {
        openChannel: () =>
          new Promise<FrameChannel>((resolve) => {
            release = resolve;
          }),
      },
      tokens,
      git,
      nodes: () => ({ owner: OWNER, workRoot: WORK_ROOT }),
      notifyOwner: async () => undefined,
      cliVersion: '2.1.321',
      sdkVersion: '0.3.321',
      models: () => ['m'],
      agentVersion: () => agentVersion,
      mirror: () => mirror,
    });
    const prepared = turns.prepare({
      sessionOwner: OWNER,
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/x', ANTHROPIC_API_KEY: 'owner-key-1539' },
      speaker: OWNER,
    });
    const child = prepared.factory({
      command: '/main/claude',
      args: ['--print'],
      cwd: prepared.cwd,
      env: prepared.env,
      signal: new AbortController().signal,
    });
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    const exited = new Promise((resolve) => child.on('exit', resolve));
    // The node reconnects with an older agent before its data connection comes.
    agentVersion = '0.2.0';
    const pair = channelPair();
    await new Promise((r) => setTimeout(r, 20));
    release(pair.main);
    await exited;
    await new Promise((r) => setTimeout(r, 20));
    expect(pair.node.received.some((f) => f.type === 'spawn')).toBe(false);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('R2 P5 — a claim that cannot be made in time: the spawn never reaches the node, and the turn fails with the reason', async () => {
    mirror = createConversationMirror({ dataDir: dir, settleWaitMs: 50 });
    // A turn holding the session that is never judged in time (its connection still open).
    const holding = mirror.begin(
      { nodeId: PLACEMENT.nodeId, sessionKey: SESSION, turnId: 'stuck' },
      [`--resume=${SID}`],
      { mirrors: true },
    );
    await holding?.ready;
    const before = opened.length;
    const turns = nodeTurns();
    const prepared = turns.prepare({
      sessionOwner: OWNER,
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/x', ANTHROPIC_API_KEY: 'owner-key-1539' },
      speaker: OWNER,
    });
    const child = prepared.factory({
      command: '/main/claude',
      args: [`--resume=${SID}`],
      cwd: prepared.cwd,
      env: prepared.env,
      signal: new AbortController().signal,
    });
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await new Promise((resolve) => child.on('exit', resolve));
    expect(opened.length).toBe(before);
    expect(errors.map((e) => e.message).join(' ')).toMatch(/still|busy/);
    await holding?.end({ neverRan: true });
  });

  it('no mirror installed (a switch off): the spawn is as before — no `mirror`', async () => {
    const { spawn } = await spawnTurn(['--print'], false);
    expect(spawn).not.toHaveProperty('mirror');
  });

  it('mirror frames from a node whose spawn did not ask are ignored (the turn goes on)', async () => {
    agentVersion = '0.1.0';
    const { pair, errors } = await spawnTurn(['--print']);
    pair.node.send({
      ch: 'mirror',
      type: 'piece',
      file: `${SID}.jsonl`,
      offset: 0,
      data: toWireData(Buffer.from('a\n')),
    });
    pair.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(errors).toEqual([]);
    expect(mirror.proven(PLACEMENT.nodeId, SID)).toMatchObject({ complete: false });
  });
});
