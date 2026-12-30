/**
 * The main side's glue for one node turn (#1531, .prd/42 §2 · §3 · §6): a turn token per spawn on the spawn frame,
 * the turn's `api` and `rpc` frames on the same data connection (C11) served by the LLM proxy and the git credentials,
 * the env cut to what may cross — and every token of the turn dead the moment it ends, however it ends.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { isNodeConnectionLost } from '@soma/common/node-connection';
import type { FrameChannel } from '@soma/remote-node/channel';
import { type Frame, fromWireData, type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeNodeOfflineBeforeSpawn } from '../../remote-node-placement';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { GitCredentials, type GitTokenAuthority } from '../git-credentials';
import { HubRefusedError } from '../hub';
import { createNodeTurns } from '../node-turns';
import { TurnTokens } from '../turn-tokens';

const MAIN_ENV: Record<string, string> = {
  PATH: '/usr/bin:/bin',
  HOME: '/main/home-SECRET',
  DATA_DIR: '/main/data-SECRET',
  SOMA_CONFIG_DIR: '/main/config-SECRET',
  CLAUDE_CONFIG_DIR: '/main/claude-SECRET',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/llmux-SECRET',
  ANTHROPIC_API_KEY: 'owner-tenant-key-SECRET-1531',
  GITHUB_TOKEN: 'ghs_main_bot_token_SECRET',
  GH_CONFIG_DIR: '/main/gh-SECRET',
  DISABLE_AUTO_COMPACT: '1',
  CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '977000',
};
const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/owner/soma-work/session-1', repo: 'owner/repo' };
const SESSION = 'work:C1:1.1';

let dataDir: string;
let tokens: TurnTokens;
let git: GitCredentials;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };
let opened: Array<{ nodeId: string; request: { sessionKey: string; turnId: string }; node: RecordingChannel }>;
let refuse: boolean;
/** Review round 2 of #1571 — the hub's own refusal (offline: nothing sent; a cap: not that). */
let refusal: Error | undefined;
let upstreamCalls: Array<{ url: string; headers: Record<string, string> }>;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-turns-'));
  tokens = new TurnTokens();
  authority = {
    mint: vi.fn(async () => ({ token: 'ghs_scoped_for_the_turn_0123456789', expiresAt: Date.now() + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
  git = new GitCredentials({ dataDir, authority, isTurnLive: (b) => tokens.isLive(b) });
  opened = [];
  refuse = false;
  refusal = undefined;
  upstreamCalls = [];
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function nodeTurns() {
  return createNodeTurns({
    // #1533 — the node's registry row: its owner and work root (the card's folder goes relative to it).
    nodes: () => ({ owner: 'U0OWNER', workRoot: '/Users/owner/soma-work' }),
    notifyOwner: async () => undefined,
    hub: {
      openChannel: (nodeId: string, request: { sessionKey: string; turnId: string }): Promise<FrameChannel> => {
        if (refusal) return Promise.reject(refusal);
        if (refuse) return Promise.reject(new Error(`node ${nodeId} is not online`));
        const { main, node } = channelPair();
        opened.push({ nodeId, request, node });
        return Promise.resolve(main);
      },
    },
    tokens,
    git,
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
    fetch: (async (url: string | URL, init?: RequestInit) => {
      upstreamCalls.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
}

function spawnOptions(env: Record<string, string>): SpawnOptions {
  return {
    command: '/main/only/claude',
    args: ['--output-format', 'stream-json', '--verbose'],
    cwd: PLACEMENT.workDir,
    env,
    signal: new AbortController().signal,
  };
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

async function startTurn() {
  const prepared = nodeTurns().prepare({
    sessionOwner: 'U0OWNER',
    sessionKey: SESSION,
    placement: PLACEMENT,
    mainEnv: MAIN_ENV,
    model: 'claude-sonnet-4-5',
  });
  const child = prepared.factory(spawnOptions(prepared.env));
  const exits: unknown[] = [];
  const errors: Error[] = [];
  child.on('exit', (...args: unknown[]) => exits.push(args));
  child.on('error', (error: Error) => errors.push(error));
  const turn = await waitFor(() => opened[0], 'the channel');
  const spawn = (await waitFor(
    () => turn.node.received.find((f) => f.type === 'spawn'),
    'the spawn frame',
  )) as SpawnFrame;
  const binding = { nodeId: PLACEMENT.nodeId, sessionKey: SESSION, turnId: turn.request.turnId };
  return { prepared, child, exits, errors, turn, spawn, binding };
}

describe('node turns (main side)', () => {
  it('the env given to the SDK holds no main credential and no main path', () => {
    const { env } = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
    });
    for (const key of Object.keys(env)) expect(isForbiddenWireEnvKey(key), key).toBe(false);
    const text = JSON.stringify(env);
    for (const value of Object.values(MAIN_ENV).filter((v) => v.includes('SECRET'))) expect(text).not.toContain(value);
    expect(env.DISABLE_AUTO_COMPACT).toBe('1');
  });

  it('every spawn opens a channel to the placed node and carries a fresh turn token, and nothing of the main side', async () => {
    const { spawn, turn, binding } = await startTurn();
    expect(turn.nodeId).toBe('node_a');
    expect(turn.request.sessionKey).toBe(SESSION);
    expect(spawn.turnId).toBe(turn.request.turnId);
    // #1533 (carried #1545 a): relative to the node's work root — no node path on the wire.
    expect(spawn.cwd).toBe('session-1');
    expect(spawn.turnToken).toMatch(/^swtt_/);
    expect(tokens.check(spawn.turnToken, binding)).toEqual({ ok: true });
    const raw = JSON.stringify(spawn);
    for (const value of Object.values(MAIN_ENV).filter((v) => v.includes('SECRET'))) expect(raw).not.toContain(value);
    expect(raw).not.toContain('/main/only/claude');
  });

  it('the turn’s rpc asks the git credentials with the turn’s binding and the placement’s repository', async () => {
    const { turn, spawn } = await startTurn();
    turn.node.send({
      ch: 'rpc',
      type: 'call',
      id: 1,
      method: 'git-credential',
      token: spawn.turnToken as string,
      params: { protocol: 'https', host: 'github.com', path: 'owner/repo.git' },
    });
    turn.node.send({
      ch: 'rpc',
      type: 'call',
      id: 2,
      method: 'git-credential',
      token: spawn.turnToken as string,
      params: { protocol: 'https', host: 'github.com', path: 'other/repo.git' },
    });
    turn.node.send({
      ch: 'rpc',
      type: 'call',
      id: 3,
      method: 'git-credential',
      token: 'swtt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      params: { protocol: 'https', host: 'github.com' },
    });
    const answers = await waitFor(() => {
      const got = turn.node.received.filter((f) => 'ch' in f && f.ch === 'rpc');
      return got.length === 3 && got;
    }, 'three rpc answers');
    const byId = new Map(answers.map((f) => [(f as { id: number }).id, f]));
    expect(byId.get(1)).toEqual({
      ch: 'rpc',
      type: 'result',
      id: 1,
      result: {
        username: 'x-access-token',
        password: 'ghs_scoped_for_the_turn_0123456789',
        password_expiry_utc: expect.any(String),
      },
    });
    expect(byId.get(2)).toMatchObject({ ch: 'rpc', type: 'fail', id: 2 });
    expect(byId.get(3)).toMatchObject({ ch: 'rpc', type: 'fail', id: 3 });
    expect(authority.mint).toHaveBeenCalledTimes(1);
  });

  it('the turn’s api frames reach the LLM upstream with the main side’s credential', async () => {
    const { turn, spawn } = await startTurn();
    turn.node.send({
      ch: 'api',
      type: 'request',
      id: 1,
      method: 'POST',
      path: '/v1/messages',
      headers: { 'x-api-key': spawn.turnToken as string },
    });
    turn.node.send({ ch: 'api', type: 'body', id: 1, data: toWireData(Buffer.from('{"model":"claude-sonnet-4-5"}')) });
    turn.node.send({ ch: 'api', type: 'end', id: 1 });
    await waitFor(() => turn.node.received.some((f) => 'ch' in f && f.type === 'end'), 'the answer');
    expect(upstreamCalls).toEqual([
      {
        url: 'http://127.0.0.1:1/llmux-SECRET/v1/messages',
        headers: expect.objectContaining({ 'x-api-key': 'owner-tenant-key-SECRET-1531' }),
      },
    ]);
    const body = turn.node.received.flatMap((f) => ('ch' in f && f.type === 'body' ? [fromWireData(f.data)] : []));
    expect(Buffer.concat(body).toString()).toBe('{"ok":true}');
  });

  it('the turn’s end kills its turn token and revokes its git tokens', async () => {
    const { turn, spawn, binding, exits } = await startTurn();
    turn.node.send({
      ch: 'rpc',
      type: 'call',
      id: 1,
      method: 'git-credential',
      token: spawn.turnToken as string,
      params: { protocol: 'https', host: 'github.com' },
    });
    await waitFor(() => turn.node.received.some((f) => 'ch' in f && f.ch === 'rpc'), 'the git answer');
    turn.node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await waitFor(() => exits.length > 0, 'the exit');
    expect(tokens.check(spawn.turnToken, binding).ok).toBe(false);
    await waitFor(() => authority.revoke.mock.calls.length > 0, 'the git revoke');
    expect(authority.revoke).toHaveBeenCalledWith('ghs_scoped_for_the_turn_0123456789');
  });

  it('a lost connection kills the turn token too', async () => {
    const { turn, spawn, binding, exits } = await startTurn();
    turn.node.close('network lost');
    await waitFor(() => exits.length > 0, 'the exit');
    expect(tokens.check(spawn.turnToken, binding).ok).toBe(false);
  });

  it('a node the hub cannot reach fails the turn, and its token dies with it', async () => {
    refuse = true;
    const prepared = nodeTurns().prepare({
      sessionOwner: 'U0OWNER',
      sessionKey: SESSION,
      placement: PLACEMENT,
      mainEnv: MAIN_ENV,
    });
    const child = prepared.factory(spawnOptions(prepared.env));
    const errors: Error[] = [];
    const exits: unknown[] = [];
    child.on('error', (e: Error) => errors.push(e));
    child.on('exit', (...a: unknown[]) => exits.push(a));
    await waitFor(() => exits.length > 0, 'the exit');
    expect(errors[0]?.message).toMatch(/not online/);
    expect(exits).toEqual([[null, null]]);
    expect((tokens as unknown as { live: Map<string, unknown> }).live.size).toBe(0);
  });

  // Review round 2 of #1571 (astra P1 1): the node went offline after the dispatch gate saw it online and before its
  // channel opened. The hub refused at once — no open-channel, no spawn frame: nothing ran there. That (and only that)
  // is noted for the card's fallback to main; a cap, any other refusal, or a plain error is not.
  it('the hub refusing an offline node notes the turn as never sent; a cap or another refusal does not', async () => {
    for (const [error, noted] of [
      [new HubRefusedError('node node_mine is not online', { offline: true }), true],
      [new HubRefusedError('node node_mine runs too many turns at once'), false],
      [new Error('node node_mine is not online'), false],
    ] as const) {
      refusal = error;
      const prepared = nodeTurns().prepare({
        sessionOwner: 'U0OWNER',
        sessionKey: SESSION,
        placement: PLACEMENT,
        mainEnv: MAIN_ENV,
      });
      const child = prepared.factory(spawnOptions(prepared.env));
      const exits: unknown[] = [];
      child.on('error', () => undefined);
      child.on('exit', (...a: unknown[]) => exits.push(a));
      await waitFor(() => exits.length > 0, 'the exit');
      expect(takeNodeOfflineBeforeSpawn(SESSION)).toBe(noted);
      expect(takeNodeOfflineBeforeSpawn(SESSION)).toBe(false);
    }
  });

  // The gate saw the node online; at the channel it is gone, or restarts into an update. A card that may still run on main
  // goes there (above). One that stays on its node ends as a lost connection: its retry waits for the node.
  it('a node that went away between the gate and the channel: a lost connection for a pinned card only', async () => {
    for (const [pinnedAt, lost] of [
      [1, true],
      [undefined, false],
    ] as const) {
      refusal = new HubRefusedError('node node_mine is updating its agent', { offline: true });
      const prepared = nodeTurns().prepare({
        sessionOwner: 'U0OWNER',
        sessionKey: SESSION,
        placement: { ...PLACEMENT, pinnedAt },
        mainEnv: MAIN_ENV,
      });
      const child = prepared.factory(spawnOptions(prepared.env));
      const errors: Error[] = [];
      const exits: unknown[] = [];
      child.on('error', (e: Error) => errors.push(e));
      child.on('exit', (...a: unknown[]) => exits.push(a));
      await waitFor(() => exits.length > 0, 'the exit');
      expect(isNodeConnectionLost(errors[0].message)).toBe(lost);
      takeNodeOfflineBeforeSpawn(SESSION);
    }
  });

  // C9 (.prd/42 §3): a PR that adds a channel to the turn's connection tests its answer time while the same turn's
  // stdout is backed up. The main side reads every frame of the connection; stdout nobody reads is held in the
  // process's buffer (and paused at the node), never in front of the turn's api answers.
  it('an api request is answered while the same turn’s stdout is backed up (8 MiB nobody reads)', async () => {
    const { child, turn, spawn } = await startTurn();
    const piece = toWireData(Buffer.alloc(64 * 1024, 0x61));
    for (let i = 0; i < 128; i += 1) turn.node.send({ type: 'stdout', data: piece });
    const asked = Date.now();
    turn.node.send({
      ch: 'api',
      type: 'request',
      id: 1,
      method: 'POST',
      path: '/v1/messages',
      headers: { 'x-api-key': spawn.turnToken as string },
    });
    turn.node.send({ ch: 'api', type: 'body', id: 1, data: toWireData(Buffer.from('{"model":"claude-sonnet-4-5"}')) });
    turn.node.send({ ch: 'api', type: 'end', id: 1 });
    await waitFor(() => turn.node.received.some((f) => 'ch' in f && f.type === 'end'), 'the answer');
    const answeredInMs = Date.now() - asked;
    // Nobody read the stdout: the process asked the node to pause, and the answer came anyway.
    expect(turn.node.received.some((f) => f.type === 'flow' && f.state === 'pause')).toBe(true);
    expect(child.stdout.readableLength).toBeGreaterThan(0);
    expect(answeredInMs).toBeLessThan(2_000);
    console.log(`[rn4a-receipt] C9: api answered in ${answeredInMs} ms behind 8 MiB of unread stdout`);
  });

  it('a stdio frame and a channel frame on one connection go to their own ends', async () => {
    const { child, turn } = await startTurn();
    const out: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    turn.node.send({ type: 'stdout', data: toWireData(Buffer.from('{"type":"system"}\n')) });
    turn.node.send({
      ch: 'rpc',
      type: 'call',
      id: 9,
      method: 'git-credential',
      token: 'swtt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      params: {},
    });
    await waitFor(() => out.length > 0 && turn.node.received.some((f: Frame) => 'ch' in f), 'both');
    expect(Buffer.concat(out).toString()).toBe('{"type":"system"}\n');
  });
});
