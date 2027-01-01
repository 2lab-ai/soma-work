/**
 * Review round 1 of #1549 (P1 ①): a node turn whose spawn never reached the node holds nothing.
 *
 * The hub refuses a turn's data connection before any frame of it reaches the node — the node is offline, at a cap,
 * its channel token was refused — and then nothing of the turn ran there: the remote process's end is certain, so the
 * child registry does not hold the session. Once the node is back, the card's next turn starts. Only a connection that
 * opened (the spawn could have reached the node) and then went away holds the session until the node confirms.
 *
 * Through the production pieces: the main side's services (the real hub — no node connected), the node-turn port, the
 * tracked spawner and the daemon's child registry.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { ChannelClose, FrameChannel } from '@soma/remote-node/channel';
import { type SpawnFrame, toWireData } from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTrackedClaudeProcessSpawner,
  getClaudeChildProcessRegistry,
} from '../../agent-runtime/claude-child-process-registry';
import { RemoteClaudeProcess } from '../../agent-runtime/remote/remote-claude-process';
import { takeNodeOfflineBeforeSpawn, takeNodeTurnNotStarted } from '../../remote-node-placement';
import type { NodePlacement } from '../../types';
import { channelPair, type RecordingChannel } from '../__fixtures__/channel-pair';
import { type ChannelRequest, EARLIER_TURN_REASON, HubRefusedError } from '../hub';
import { createNodeTurns } from '../node-turns';
import { createRemoteNodeServices, type RemoteNodeServices } from '../services';
import { deferredChannel } from '../turn-channel';

const PLACEMENT = { nodeId: 'node_0123456789abcdef', workDir: '/Users/owner/soma-work/s1', repo: 'owner/repo' };
const SESSION = 'work:C1549:1.1';
const MAIN_ENV = {
  PATH: '/usr/bin:/bin',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
  ANTHROPIC_API_KEY: 'owner-tenant-key-SECRET-1549',
};

let dataDir: string;
let services: RemoteNodeServices;
/** Whether the node is back: off, every channel goes to the real hub (which has no node — refused). */
let online: boolean;
let opened: Array<{ request: ChannelRequest; node: RecordingChannel }>;
/** What the hub answers instead, when set. */
let answer: ((request: ChannelRequest) => Promise<FrameChannel>) | undefined;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-refused-spawn-'));
  services = createRemoteNodeServices({
    dataDir,
    gitAuthority: { mint: vi.fn(), revoke: vi.fn(async () => undefined) },
  });
  online = false;
  opened = [];
  answer = undefined;
  takeNodeTurnNotStarted(SESSION);
});

afterEach(() => {
  getClaudeChildProcessRegistry().resetForTests();
  services.gitCredentials.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function port() {
  return createNodeTurns({
    nodes: () => ({ owner: 'U0OWNER', workRoot: '/Users/owner/soma-work' }),
    notifyOwner: async () => undefined,
    hub: {
      openChannel: (nodeId: string, request: ChannelRequest): Promise<FrameChannel> => {
        if (answer) return answer(request);
        if (!online) return services.hub.openChannel(nodeId, request);
        const { main, node } = channelPair();
        opened.push({ request, node });
        return Promise.resolve(main);
      },
    },
    tokens: services.turnTokens,
    git: services.gitCredentials,
    cliVersion: '2.1.321',
    sdkVersion: '0.3.1',
    models: () => ['claude-sonnet-4-5'],
  });
}

/** One SDK spawn of the card's turn, through the tracked spawner (the registry owns the child). */
function spawnTurn(args: string[] = ['--output-format', 'stream-json'], placement: NodePlacement = PLACEMENT) {
  const prepared = port().prepare({
    sessionOwner: 'U0OWNER',
    sessionKey: SESSION,
    placement,
    mainEnv: MAIN_ENV,
  });
  const spawner = createTrackedClaudeProcessSpawner(undefined, { sessionKey: SESSION }, prepared.factory);
  const options: SpawnOptions = {
    command: '/main/only/claude',
    args,
    cwd: PLACEMENT.workDir,
    env: prepared.env,
    signal: new AbortController().signal,
  };
  const child = spawner(options);
  const exits: unknown[] = [];
  const errors: Error[] = [];
  child.on('exit', (...args: unknown[]) => exits.push(args));
  child.on('error', (error: Error) => errors.push(error));
  return { child, exits, errors };
}

describe('a node turn whose spawn never reached the node (P1 ①, review round 1 of #1549)', () => {
  it('the hub refused it (node offline): no hold — and once the node is back, the card’s next turn starts', async () => {
    const registry = getClaudeChildProcessRegistry();
    const first = spawnTurn();
    await vi.waitFor(() => expect(first.exits).toHaveLength(1));
    expect(first.errors[0]?.message).toMatch(/not online/);
    expect((first.child as unknown as { exitConfirmed: boolean }).exitConfirmed).toBe(true);
    // Nothing of the turn ran on the node: the session is free at once.
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
    expect(await registry.waitForSessionExit(SESSION, 0)).toBe(true);

    // The node is back: the card's next turn gets its data connection and its spawn frame.
    online = true;
    const second = spawnTurn();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const spawn = (await vi.waitFor(() => {
      const frame = opened[0].node.received.find((f) => f.type === 'spawn');
      if (!frame) throw new Error('no spawn frame yet');
      return frame;
    })) as SpawnFrame;
    // #1533 (carried #1545 a): relative to the node's work root — no node path on the wire.
    expect(spawn.cwd).toBe('s1');
    expect(opened[0].request.sessionKey).toBe(SESSION);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);
    opened[0].node.send({ type: 'exit', code: 0, signal: null, cleared: true });
    await vi.waitFor(() => expect(second.exits).toEqual([[0, null]]));
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });

  it('a connection that opened and then went away still holds the session until the node confirms', async () => {
    const registry = getClaudeChildProcessRegistry();
    online = true;
    const turn = spawnTurn();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    await vi.waitFor(() => expect(opened[0].node.received.some((f) => f.type === 'spawn')).toBe(true));
    opened[0].node.close('network lost');
    await vi.waitFor(() => expect(turn.exits).toHaveLength(1));
    expect((turn.child as unknown as { exitConfirmed: boolean }).exitConfirmed).toBe(false);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);
    expect(registry.confirmRemoteExit(SESSION, opened[0].request.turnId)).toBe(true);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);
  });
});

// Bot review of #1768 at 798dd1c6 — a turn that did not start is asked again by the turn itself, with its own words
// (`ClaudeHandler.streamOrdinaryTurn`). The port says which one that is, by what the main side knows of its channel.
describe('a turn that may ask its node again', () => {
  const refused = (options: ConstructorParameters<typeof HubRefusedError>[1]) => () =>
    Promise.reject(new HubRefusedError('not opened', options));
  /** A data connection that was there, and ended before the node's first message on it — or after. */
  const ended = (info: Partial<ChannelClose>) => () => {
    const { main } = channelPair();
    const closes: Array<(info: ChannelClose) => void> = [];
    setTimeout(() => {
      for (const listener of closes) listener({ initiatedLocally: false, reason: 'socket closed (1006)', ...info });
    }, 5);
    return Promise.resolve({
      ...main,
      neverOpened: info.neverOpened,
      onClose: (l) => void closes.push(l),
    } as FrameChannel);
  };

  // Bot review of #1768 at d5034312: there was no channel yet, so nobody said it, and a rollback the turn had taken was lost.
  it('the wire guard refuses its spawn before any connection: not asked again, and it says so', () => {
    expect(() => spawnTurn(['--settings', MAIN_ENV.ANTHROPIC_API_KEY])).toThrow(/refus/i);
    expect(takeNodeTurnNotStarted(SESSION)).toBe('not-sent');
    expect(opened).toEqual([]);
  });

  it.each([
    ['its connection went before the node came', refused({ lost: true }), 'lost'],
    ['… or before the node’s first message on it', ended({ lost: true, neverOpened: true }), 'lost'],
    ['an earlier run of the card did not end there', refused({ earlierTurn: true }), 'earlier-run'],
    ['refused on purpose (a cap, a removed node): not asked again', refused({}), 'not-sent'],
    ['the node is offline', refused({ offline: true }), 'away'],
    ['closed on purpose before it began', ended({ neverOpened: true }), 'not-sent'],
    // An agent before 0.6.0 has the plain channel: its spawn leaves with the connection, so nobody can say that it did not
    // run, whether the node has said anything or not. Asked again it could run twice.
    ['lost on a plain channel, or when it had begun: it may have run', ended({ lost: true }), undefined],
  ])('%s', async (_what, hub, why) => {
    answer = hub;
    const turn = spawnTurn();
    await vi.waitFor(() => expect(turn.exits).toHaveLength(1));
    expect(takeNodeTurnNotStarted(SESSION)).toBe(why);
    expect(takeNodeTurnNotStarted(SESSION)).toBeUndefined();
  });

  // V3.4, and bot review of #1768 at 798dd1c6: a card that never ran there goes to the main host instead of asking again.
  it.each([
    ['offline', refused({ offline: true }), true, true],
    ['lost before the node came', refused({ lost: true }), true, false],
    ['lost before its first message', ended({ lost: true, neverOpened: true }), true, false],
    ['lost when it may have run', ended({ lost: true }), false, false],
    ['refused on purpose', refused({}), false, false],
  ])('the card’s first turn there, %s: may the main host take it — and not that of a card that ran there', async (_what, hub, first, again) => {
    for (const [pinnedAt, offline] of [
      [undefined, first],
      [1, again],
    ] as const) {
      let asked: ChannelRequest | undefined;
      answer = (request) => {
        asked = request;
        return hub();
      };
      const turn = spawnTurn(undefined, pinnedAt === undefined ? PLACEMENT : { ...PLACEMENT, pinnedAt });
      await vi.waitFor(() => expect(turn.exits).toHaveLength(1));
      expect(takeNodeOfflineBeforeSpawn(SESSION)).toBe(offline);
      expect(asked?.afterEarlierTurn === true).toBe(pinnedAt !== undefined);
      takeNodeTurnNotStarted(SESSION);
      getClaudeChildProcessRegistry().resetForTests();
    }
  });

  it('not one that was stopped, whatever its channel comes to: nothing of it was sent', async () => {
    let fail!: (error: Error) => void;
    answer = () => new Promise((_resolve, reject) => (fail = reject));
    const turn = spawnTurn();
    await vi.waitFor(() => expect(fail).toBeDefined());
    turn.child.kill('SIGTERM');
    fail(new HubRefusedError(EARLIER_TURN_REASON, { lost: true, earlierTurn: true }));
    await vi.waitFor(() => expect(turn.exits).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(takeNodeTurnNotStarted(SESSION)).toBe('not-sent');
  });
});

/**
 * Review round 2 of #1549 (P1 ①): a SIGKILL whose deadline runs out before the channel opened. The process ends
 * itself (the node never answered) — and whether its spawn was ever sent must be known before its `exit` is emitted,
 * or the registry holds the session on an exit that could not have run anything. Real pieces: `deferredChannel`,
 * `RemoteClaudeProcess`, the daemon's child registry.
 */
describe('a SIGKILL deadline that runs out before the channel opened (P1 ①, review round 2 of #1549)', () => {
  const spawn = { cwd: PLACEMENT.workDir, args: ['--print'], env: {}, cliVersion: '2.1.321', turnId: 'turn-killed' };

  it('never sent: the exit is confirmed and holds nothing; the connection that comes later is closed unused', async () => {
    const registry = getClaudeChildProcessRegistry();
    let open!: (channel: FrameChannel) => void;
    const channel = deferredChannel(new Promise<FrameChannel>((resolve) => (open = resolve)));
    const child = new RemoteClaudeProcess({ channel, spawn, killExitDeadlineMs: 30 });
    const exits: unknown[] = [];
    child.on('error', () => undefined);
    child.on('exit', (...args: unknown[]) => exits.push(args));
    registry.track(child, { sessionKey: SESSION });
    expect(child.kill('SIGKILL')).toBe(true);
    await vi.waitFor(() => expect(exits).toHaveLength(1));
    expect(child.exitConfirmed).toBe(true);
    expect(registry.hasLiveChildFor(SESSION)).toBe(false);

    // The node dials in after all: nothing of the turn reaches it, and the connection is closed.
    const { main, node } = channelPair();
    open(main);
    await vi.waitFor(() => expect(node.isClosed).toBe(true));
    expect(node.received).toEqual([]);
  });

  // Bot review of #1768 at a0c278dd (P1): a turn may wait up to 20 s for its node, with its spawn queued here.
  describe('stopped before the channel opened: it ends here, and neither the spawn nor the stop is ever sent', () => {
    function waiting(abort?: AbortSignal) {
      let open!: (channel: FrameChannel) => void;
      const channel = deferredChannel(new Promise<FrameChannel>((resolve) => (open = resolve)));
      const child = new RemoteClaudeProcess({ channel, spawn, ...(abort ? { abort } : {}) });
      const exits: unknown[] = [];
      const errors: unknown[] = [];
      child.on('error', (error) => errors.push(error));
      child.on('exit', (...args: unknown[]) => exits.push(args));
      getClaudeChildProcessRegistry().track(child, { sessionKey: SESSION });
      return { child, exits, errors, open };
    }
    async function nothingGoesOut(turn: ReturnType<typeof waiting>) {
      await Promise.resolve();
      expect(turn.exits).toEqual([[null, 'SIGTERM']]);
      expect(turn.errors).toEqual([]);
      expect(turn.child.killed).toBe(true);
      expect(turn.child.exitConfirmed).toBe(true);
      expect(getClaudeChildProcessRegistry().hasLiveChildFor(SESSION)).toBe(false);
      const { main, node } = channelPair();
      turn.open(main); // the node dials after all
      await vi.waitFor(() => expect(node.isClosed).toBe(true));
      expect(node.received).toEqual([]);
    }

    it('by a kill', async () => {
      const turn = waiting();
      expect(turn.child.kill('SIGTERM')).toBe(true);
      await nothingGoesOut(turn);
    });

    // Bot review of #1768 at d774c3ff: the SDK listens once the spawn hook has returned, and waits for an exit it missed.
    it('by a registry that drains, as the process is made: who listens from the next step on hears its end', async () => {
      await getClaudeChildProcessRegistry().drain();
      const turn = waiting();
      expect([turn.child.killed, turn.child.signalCode]).toEqual([true, 'SIGKILL']);
      const heard: unknown[] = [];
      turn.child.on('exit', (...args: unknown[]) => heard.push(args));
      await Promise.resolve();
      expect(heard).toEqual([[null, 'SIGKILL']]);
      expect(getClaudeChildProcessRegistry().hasLiveChildFor(SESSION)).toBe(false);
    });

    it('by the turn’s own abort, which comes before the SDK’s signal', async () => {
      const abort = new AbortController();
      const turn = waiting(abort.signal);
      abort.abort();
      await nothingGoesOut(turn);
    });

    it('… also one that was aborted before it was spawned', async () => {
      const turn = waiting(AbortSignal.abort());
      await new Promise((resolve) => setImmediate(resolve));
      await nothingGoesOut(turn);
    });

    // Bot review of #1768 at 5a08289f: the SDK's own signal comes two seconds later, and the CLI could start in between.
    it('once the channel is open, and nothing was heard of the CLI: the stop goes right behind the spawn', async () => {
      const abort = new AbortController();
      const turn = waiting(abort.signal);
      const { main, node } = channelPair();
      turn.open(main);
      await vi.waitFor(() => expect(node.received.some((f) => f.type === 'spawn')).toBe(true));
      abort.abort();
      await vi.waitFor(() => expect(node.received.map((f) => f.type)).toEqual(['spawn', 'kill']));
      expect(turn.exits).toEqual([]); // the node has the spawn: its answer is awaited
      node.send({ type: 'exit', code: null, signal: null, cleared: true });
      await vi.waitFor(() => expect(turn.exits).toEqual([[null, null]]));
      expect(turn.child.exitConfirmed).toBe(true);
      expect(turn.child.kill('SIGTERM')).toBe(false); // the SDK's own, two seconds later: nobody is left to hear it
      expect(node.received.map((f) => f.type)).toEqual(['spawn', 'kill']);
    });

    it.each([
      'stdout',
      'stderr',
    ] as const)('once the CLI has said something (%s) the abort leaves it to the SDK, which lets it end first', async (type) => {
      const abort = new AbortController();
      const turn = waiting(abort.signal);
      const { main, node } = channelPair();
      turn.open(main);
      await vi.waitFor(() => expect(node.received.some((f) => f.type === 'spawn')).toBe(true));
      node.send({ type, data: toWireData(Buffer.from('ready')) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      abort.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(turn.exits).toEqual([]);
      expect(node.received.filter((f) => f.type === 'kill')).toEqual([]);
      turn.child.kill('SIGTERM');
      await vi.waitFor(() => expect(node.received).toContainEqual({ type: 'kill', signal: 'SIGTERM' }));
    });
  });

  it('sent: the same deadline after the channel opened holds the session until the node confirms', async () => {
    const registry = getClaudeChildProcessRegistry();
    const { main, node } = channelPair();
    const channel = deferredChannel(Promise.resolve(main));
    const child = new RemoteClaudeProcess({
      channel,
      spawn: { ...spawn, turnId: 'turn-sent' },
      killExitDeadlineMs: 30,
    });
    const exits: unknown[] = [];
    child.on('error', () => undefined);
    child.on('exit', (...args: unknown[]) => exits.push(args));
    registry.track(child, { sessionKey: SESSION });
    await vi.waitFor(() => expect(node.received.some((f) => f.type === 'spawn')).toBe(true));
    child.kill('SIGKILL');
    await vi.waitFor(() => expect(exits).toHaveLength(1));
    expect(child.exitConfirmed).toBe(false);
    expect(registry.hasLiveChildFor(SESSION)).toBe(true);
    expect(registry.confirmRemoteExit(SESSION, 'turn-sent')).toBe(true);
  });
});
