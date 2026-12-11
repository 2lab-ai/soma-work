/**
 * RN-9 (#1540, D6-c) — the node-turn port and a card's chosen checkout: the spawn frame's `cwd` is the checkout, an
 * absolute node path (outside the work root, so not relative to it), with `checkout {root, cardFolder}` — the allowed
 * root it was chosen under and the card's folder relative to the work root (its uploads); with the main side's HOME
 * spelled like the node's, the frame still goes (a node path is never taken for a main one). The checkout's root must still be one the node's owner allows — when the turn
 * is prepared and again at the spawn — and the node's agent must work in checkouts (0.4.0): an older one is never sent
 * the frame (it would refuse it), the turn is refused before anything goes out.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { FrameChannel } from '@soma/remote-node/channel';
import type { SpawnFrame } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeTurnUnavailableError } from '../../agent-runtime/node-placement';
import { takeNodeOfflineBeforeSpawn } from '../../remote-node-placement';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials } from '../git-credentials';
import { createNodeTurns, type NodeRow } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const OWNER = 'U0NODEOWNER';
const SHARED_HOME = '/Users/owner';
const WORK_ROOT = `${SHARED_HOME}/soma-work`;
const ROOT = `${SHARED_HOME}/src`;
const CHECKOUT = { root: ROOT, path: `${ROOT}/soma-work` };
const PLACEMENT = { nodeId: 'node_a', workDir: `${WORK_ROOT}/session-1`, checkout: CHECKOUT };
const SESSION = 'work:C1:1.1';
const MAIN_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: SHARED_HOME,
  DATA_DIR: '/main/data',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/llmux',
  ANTHROPIC_API_KEY: 'owner-tenant-key-1540',
};

let dir: string;
let tokens: TurnTokens;
let git: GitCredentials;
let opened: Array<{ node: RecordingChannel }>;
let rows: Record<string, NodeRow>;
let works: boolean;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-checkout-')));
  tokens = new TurnTokens();
  git = new GitCredentials({
    dataDir: dir,
    authority: { mint: vi.fn(), revoke: vi.fn() } as never,
    isTurnLive: (b) => tokens.isLive(b),
  });
  opened = [];
  rows = { node_a: { owner: OWNER, workRoot: WORK_ROOT, allowedRoots: [ROOT] } };
  works = true;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function nodeTurns() {
  return createNodeTurns({
    hub: {
      openChannel: (): Promise<FrameChannel> => {
        const { main, node } = channelPair();
        opened.push({ node });
        return Promise.resolve(main);
      },
      worksInCheckouts: () => works,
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

const spawnOptions = (env: Record<string, string>, cwd: string): SpawnOptions => ({
  command: '/main/claude',
  args: ['--model', 'm'],
  cwd,
  env,
  signal: new AbortController().signal,
});

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const prepare = (placement: unknown = PLACEMENT) =>
  nodeTurns().prepare({
    sessionOwner: OWNER,
    sessionKey: SESSION,
    placement: placement as never,
    mainEnv: MAIN_ENV,
    speaker: OWNER,
  });

describe('RN-9 — the node-turn port and a chosen checkout', () => {
  it('the spawn’s cwd is the checkout (a node path), the card folder relative to the work root beside it', async () => {
    const prepared = prepare();
    expect(prepared.cwd).toBe(CHECKOUT.path);
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'the spawn')) as SpawnFrame;
    expect(spawn.cwd).toBe(CHECKOUT.path);
    expect(spawn.checkout).toEqual({ root: ROOT, cardFolder: 'session-1' });
    expect(errors).toEqual([]);
  });

  it('a root the owner no longer allows: the turn is not prepared (nothing opened)', () => {
    rows.node_a = { ...rows.node_a, allowedRoots: [`${SHARED_HOME}/other`] };
    expect(() => prepare()).toThrow(NodeTurnUnavailableError);
    rows.node_a = { owner: OWNER, workRoot: WORK_ROOT };
    expect(() => prepare()).toThrow(/허용 루트/);
    expect(opened).toEqual([]);
  });

  it('a damaged checkout (outside its root) is refused by the wire’s own rule', () => {
    expect(() => prepare({ ...PLACEMENT, checkout: { root: ROOT, path: `${SHARED_HOME}/elsewhere` } })).toThrow(
      NodeTurnUnavailableError,
    );
  });

  it('the root taken back between the preparing and the spawn: no channel is opened, the spawn fails', async () => {
    const prepared = prepare();
    rows.node_a = { ...rows.node_a, allowedRoots: undefined };
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => errors.length > 0, 'the failure');
    expect(opened).toEqual([]);
  });

  it('an agent older than 0.4.0 is never sent the frame: the spawn fails before a channel opens — update the agent', async () => {
    works = false;
    const prepared = prepare();
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => errors.length > 0, 'the failure');
    expect(errors[0].message).toMatch(/agent|에이전트/);
    expect(opened).toEqual([]);
  });

  it('review P2-1: an offline node is not called too old — the hub refuses it as offline, so the card may fall back', async () => {
    const offline = createNodeTurns({
      hub: {
        openChannel: () => Promise.reject(Object.assign(new Error('the node is offline'), { offline: true })),
        isOnline: () => false,
        worksInCheckouts: () => false,
      },
      tokens,
      git,
      nodes: (id) => rows[id],
      notifyOwner: async () => undefined,
      cliVersion: '2.1.321',
      sdkVersion: '0.3.1',
      models: () => ['claude-sonnet-4-5'],
    });
    takeNodeOfflineBeforeSpawn(SESSION);
    const prepared = offline.prepare({
      sessionOwner: OWNER,
      sessionKey: SESSION,
      placement: PLACEMENT as never,
      mainEnv: MAIN_ENV,
      speaker: OWNER,
    });
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => errors.length > 0, 'the failure');
    expect(errors[0].message).not.toMatch(/오래됐/);
    expect(takeNodeOfflineBeforeSpawn(SESSION)).toBe(true);
  });

  it('review K5: the root taken back while the data channel opens — checked again right before the spawn goes, so it never does', async () => {
    let release: (channel: FrameChannel) => void = () => {};
    let nodeEnd: { received: unknown[] } | undefined;
    const slow = createNodeTurns({
      hub: {
        openChannel: () =>
          new Promise<FrameChannel>((resolve) => {
            const { main, node } = channelPair();
            nodeEnd = node;
            release = () => resolve(main);
          }),
        isOnline: () => true,
        worksInCheckouts: () => true,
      },
      tokens,
      git,
      nodes: (id) => rows[id],
      notifyOwner: async () => undefined,
      cliVersion: '2.1.321',
      sdkVersion: '0.3.1',
      models: () => ['claude-sonnet-4-5'],
    });
    const prepared = slow.prepare({
      sessionOwner: OWNER,
      sessionKey: SESSION,
      placement: PLACEMENT as never,
      mainEnv: MAIN_ENV,
      speaker: OWNER,
    });
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => nodeEnd, 'the channel to be asked for');
    rows.node_a = { ...rows.node_a, allowedRoots: undefined };
    release(undefined as never);
    await waitFor(() => errors.length > 0, 'the failure');
    await new Promise((r) => setTimeout(r, 20));
    expect((nodeEnd as { received: Array<{ type?: string }> }).received.some((f) => f.type === 'spawn')).toBe(false);
  });

  it('merge with RN-8: the agent came back older than 0.4.0 while the data channel opened — the spawn never goes', async () => {
    let release: (channel: FrameChannel) => void = () => {};
    let nodeEnd: { received: unknown[] } | undefined;
    let current = true;
    const slow = createNodeTurns({
      hub: {
        openChannel: () =>
          new Promise<FrameChannel>((resolve) => {
            const { main, node } = channelPair();
            nodeEnd = node;
            release = () => resolve(main);
          }),
        isOnline: () => true,
        worksInCheckouts: () => current,
      },
      tokens,
      git,
      nodes: (id) => rows[id],
      notifyOwner: async () => undefined,
      cliVersion: '2.1.321',
      sdkVersion: '0.3.1',
      models: () => ['claude-sonnet-4-5'],
    });
    const prepared = slow.prepare({
      sessionOwner: OWNER,
      sessionKey: SESSION,
      placement: PLACEMENT as never,
      mainEnv: MAIN_ENV,
      speaker: OWNER,
    });
    const child = prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const errors: Error[] = [];
    child.on('error', (error: Error) => errors.push(error));
    await waitFor(() => nodeEnd, 'the channel to be asked for');
    current = false;
    release(undefined as never);
    await waitFor(() => errors.length > 0, 'the failure');
    await new Promise((r) => setTimeout(r, 20));
    expect(errors[0].message).toMatch(/에이전트/);
    expect((nodeEnd as { received: Array<{ type?: string }> }).received.some((f) => f.type === 'spawn')).toBe(false);
  });

  it('review fable 7: its root taken back, but another allowed root holds the checkout — it runs, under that root', async () => {
    rows.node_a = { ...rows.node_a, allowedRoots: [CHECKOUT.path] };
    const prepared = prepare();
    prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'the spawn')) as SpawnFrame;
    expect(spawn.cwd).toBe(CHECKOUT.path);
    expect(spawn.checkout).toEqual({ root: CHECKOUT.path, cardFolder: 'session-1' });
  });

  it('no checkout: the frame names none, and an older agent runs it as before', async () => {
    works = false;
    const { checkout: _none, ...plain } = PLACEMENT;
    const prepared = prepare(plain);
    prepared.factory(spawnOptions(prepared.env, prepared.cwd));
    const turn = await waitFor(() => opened[0], 'the channel');
    const spawn = (await waitFor(() => turn.node.received.find((f) => f.type === 'spawn'), 'the spawn')) as SpawnFrame;
    expect(spawn).not.toHaveProperty('checkout');
  });
});
