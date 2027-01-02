/**
 * What a turn's data connection takes while the node is still getting the CLI (#1528, review round 2): the frames the
 * main side sends meanwhile wait — bounded by the bytes as they came off the wire and by their number, a second
 * `spawn` refused before it is kept — and they reach the executor only while the connection is still good. A data
 * connection that closed, or whose control connection was lost before its CLI started, starts no CLI.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Frame, toWireData } from '@soma/remote-node/frames';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AgentHarness,
  CLI,
  createAgentHarness,
  FAST,
  startRegistryWithCli,
  type Turn,
  waitFor,
} from '../__fixtures__/agent-harness';
import { writeFakeClaude } from '../__fixtures__/fake-cli';
import type { MainChannel } from '../__fixtures__/fake-main';
import type { FakeRegistry } from '../__fixtures__/fake-registry';
import type { AgentTiming } from '../agent';
import type { CliCache } from '../cli-cache';
import { createCliProcessLedger, newRunId } from '../cli-processes';

let work: string;
let registry: FakeRegistry;
let fakeCli: string;
let h: AgentHarness;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-waiting-')));
  registry = await startRegistryWithCli(work);
  fakeCli = writeFakeClaude(path.join(work, 'held-cli'), CLI);
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});
beforeEach(async () => {
  h = await createAgentHarness(work, registry);
});
afterEach(async () => {
  await h.close();
});

/** A CLI cache whose fetch ends only when the test says so. */
function heldCache(): { cache: CliCache; release: () => void } {
  let release: () => void = () => undefined;
  const fetched = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    cache: {
      resolve: async () => {
        await fetched;
        return fakeCli;
      },
      cached: () => [],
    },
    release,
  };
}

/** A spawn of the `mark` CLI: if the binary ever runs, `marker` exists. */
function markSpawn(channel: MainChannel, marker: string, extraArgs: string[] = []): Frame {
  const cwd = path.join(h.credentials.workRoot, channel.sessionKey);
  fs.mkdirSync(cwd, { recursive: true });
  return {
    type: 'spawn',
    cwd,
    args: ['mark', marker, h.paths.run, ...extraArgs],
    env: {},
    cliVersion: CLI,
    turnId: channel.turnId,
  };
}

const started = () => h.logs.filter((line) => /started \(pid/.test(line));
const errors = (turn: Turn) => turn.frames.flatMap((f) => (f.type === 'error' ? [f.message] : []));

describe('frames that wait for the CLI', { timeout: 60_000 }, () => {
  it('a data connection the main side closed while the CLI was being fetched starts no CLI when the fetch ends', async () => {
    const held = heldCache();
    h.start({ cliCache: held.cache });
    await h.main.waitFor('hello');
    const { channel } = await h.turn({ sessionKey: 'sess-w1' });
    const marker = path.join(h.root, 'w1-ran');
    channel.send(markSpawn(channel, marker));
    channel.send({ type: 'stdin-end' });
    channel.close('the main side gave up on the turn');
    await waitFor(
      () => h.logs.some((line) => line.includes(`channel ${channel.channelId} closed`)),
      5_000,
      'the node to see the close',
    );
    held.release();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(fs.existsSync(marker)).toBe(false);
    expect(started()).toEqual([]);
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-w1', 5_000);
    expect(ended.cleared).toBe(true);
  });

  it('a turn is on disk before its data connection opens: while its CLI is fetched, the record names it (preparing)', async () => {
    const held = heldCache();
    h.start({ cliCache: held.cache });
    await h.main.waitFor('hello');
    const { channel } = await h.turn({ sessionKey: 'sess-w7', turnId: 'prep-1' });
    // The data connection is open and the CLI not there yet: an agent killed now leaves the next one this record.
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([
      { state: 'preparing', sessionKey: 'sess-w7', turnId: 'prep-1', channelId: channel.channelId },
    ]);
    channel.close('done');
    held.release();
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-w7', 5_000);
    await waitFor(() => createCliProcessLedger(h.paths.run).list().length === 0, 5_000, 'the record to go');
  });

  it('a turn still being prepared is left alone by the sweeps that run meanwhile — not reported, its record kept', async () => {
    // An earlier turn the node cannot confirm (its marker scan fails) keeps sweeps coming.
    createCliProcessLedger(h.paths.run).record({
      runId: newRunId(),
      pid: 2 ** 22 + 4500,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-old',
      turnId: 'old-1',
      channelId: 'ch_old',
      marker: 'marker-old',
      turnStartedAt: Date.now() - 5_000,
    });
    const held = heldCache();
    h.start({
      cliCache: held.cache,
      timing: { ...FAST, orphanRetryMs: 150 },
      processes: {
        findMarked: async () => {
          throw new Error('injected: the marker scan fails');
        },
      },
    });
    await h.main.waitFor('hello');
    const { channel } = await h.turn({ sessionKey: 'sess-w9', turnId: 'prep-9' });
    const sweeps = h.logs.filter((line) => line.startsWith('sweep:')).length;
    await waitFor(
      () => h.logs.filter((line) => line.startsWith('sweep:')).length >= sweeps + 2,
      10_000,
      'two sweeps while the turn is prepared',
    );
    expect(h.main.events.filter((e) => e.type === 'turn-ended' && e.sessionKey === 'sess-w9')).toEqual([]);
    expect(createCliProcessLedger(h.paths.run).list()).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: 'preparing', sessionKey: 'sess-w9' })]),
    );
    channel.close('done');
    held.release();
  });

  describe('a turn whose session has an earlier one here that has not ended', () => {
    /** An earlier turn whose end the node cannot confirm until the test says so. */
    async function withEarlierTurn(earlierTurnWaitMs: number, orphanRetryMs = 150, more: Partial<AgentTiming> = {}) {
      createCliProcessLedger(h.paths.run).record({
        runId: newRunId(),
        pid: 2 ** 22 + 4501,
        startedAt: 'Mon Nov 30 10:00:00 2026',
        sessionKey: 'sess-old',
        turnId: 'old-1',
        channelId: 'ch_old',
        marker: 'marker-old',
        turnStartedAt: Date.now() - 5_000,
      });
      const earlier = { ended: false, looks: 0 };
      h.start({
        timing: { ...FAST, orphanRetryMs, earlierTurnWaitMs, ...more },
        processes: {
          findMarked: async () => {
            earlier.looks += 1;
            if (!earlier.ended) throw new Error('injected: the marker scan fails');
            return [];
          },
        },
      });
      await h.main.waitFor('hello');
      const before = earlier.looks; // the one at the start
      const { channel, turn } = await h.turn({ sessionKey: 'sess-old', turnId: 'next-1' });
      const marker = path.join(h.root, 'next-ran');
      channel.send(markSpawn(channel, marker));
      channel.send({ type: 'stdin-end' });
      return { channel, turn, marker, earlier, before };
    }

    it('its data connection is there at once, and its CLI starts once the earlier turn has ended', async () => {
      const { turn, marker, earlier } = await withEarlierTurn(60_000);
      await new Promise((r) => setTimeout(r, 1_000));
      expect([turn.closed(), fs.existsSync(marker), started()]).toEqual([false, false, []]);
      earlier.ended = true;
      await waitFor(() => turn.exit(), 15_000, 'the turn to run');
      expect(turn.exit()).toMatchObject({ code: 0, cleared: true });
      expect(fs.existsSync(marker)).toBe(true);
    });

    it('… a stop meanwhile ends it there, and no CLI runs', async () => {
      const { channel, turn, marker, earlier, before } = await withEarlierTurn(60_000, 600_000);
      await waitFor(() => earlier.looks > before, 15_000, 'the turn to wait: it has the earlier one looked for');
      channel.send({ type: 'kill', signal: 'SIGTERM' });
      await waitFor(() => turn.exit(), 5_000, 'the turn to end');
      expect(turn.exit()).toMatchObject({ cleared: true });
      expect(fs.existsSync(marker)).toBe(false);
    });

    // Bot review of #1768 at 8cc76c60.
    it('… also when the earlier one has ended by the next look: nothing of it is begun', async () => {
      const { channel, turn, earlier, before } = await withEarlierTurn(60_000, 600_000, { earlierTurnLookMs: 1_500 });
      await waitFor(() => earlier.looks > before, 15_000, 'the turn to wait');
      const folder = path.join(h.credentials.workRoot, 'sess-old');
      fs.rmdirSync(folder); // the executor would make it
      channel.send({ type: 'kill', signal: 'SIGTERM' });
      earlier.ended = true;
      const run = createCliProcessLedger(h.paths.run);
      for (const record of run.list()) if (record.turnId === 'old-1') run.remove(record.runId);
      await waitFor(() => turn.exit(), 5_000, 'the turn to end');
      expect(errors(turn)).toEqual(['the main side ended the turn before its CLI started']);
      expect(fs.existsSync(folder)).toBe(false);
    });

    // Bot review of #1768 at d774c3ff.
    it('… also when the earlier one has ended by the time it looks again, past that time', async () => {
      const { turn, marker, earlier, before } = await withEarlierTurn(1_500, 600_000);
      await waitFor(() => earlier.looks > before, 15_000, 'the turn to wait');
      // This process is held up over the end of the wait, and the earlier turn ends meanwhile.
      earlier.ended = true;
      const run = createCliProcessLedger(h.paths.run);
      for (const record of run.list()) if (record.turnId === 'old-1') run.remove(record.runId);
      const heldUp = performance.now() + 1_800;
      while (performance.now() < heldUp);
      await waitFor(() => turn.closed(), 5_000, 'the turn to end');
      expect(errors(turn).join()).toContain('an earlier turn of its session has not ended here in time');
      expect([fs.existsSync(marker), started()]).toEqual([false, []]);
    });

    it('… the control connection goes meanwhile, and this main side cannot take the turn back: it is over', async () => {
      const { turn, marker, earlier, before } = await withEarlierTurn(60_000, 600_000);
      await waitFor(() => earlier.looks > before, 15_000, 'the turn to wait');
      h.main.dropControl(h.credentials.nodeId);
      await waitFor(() => turn.closed(), 5_000, 'the turn to end');
      expect([fs.existsSync(marker), started()]).toEqual([false, []]);
    });

    it('… and it is refused, in words, when that takes too long', async () => {
      const { turn, marker } = await withEarlierTurn(500);
      await waitFor(() => turn.closed(), 5_000, 'the turn to end');
      expect(errors(turn).join()).toContain('an earlier turn of its session has not ended here in time');
      expect([fs.existsSync(marker), started()]).toEqual([false, []]);
    });
  });

  it('a turn the node cannot keep on disk gets no data connection — its one-time token is never used', async () => {
    h.start();
    await h.main.waitFor('hello');
    fs.chmodSync(h.paths.run, 0o500);
    try {
      // Never answered (no data connection comes): it is let go when the stand-in main closes.
      h.main
        .openChannel(h.credentials.nodeId, { sdkVersion: '9.9.1', cliVersion: CLI, sessionKey: 'sess-w8' })
        .catch(() => undefined);
      await waitFor(
        () => h.logs.some((line) => /cannot keep the turn/.test(line)),
        5_000,
        'the node to refuse the turn',
      );
      await new Promise((r) => setTimeout(r, 500));
      expect(h.main.count('channel')).toBe(0);
    } finally {
      fs.chmodSync(h.paths.run, 0o700);
    }
  });

  it('control lost before a turn’s CLI started: its data connection takes no spawn — none starts within the grace', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-w2' });
    h.main.dropControl(h.credentials.nodeId);
    await waitFor(
      () => h.logs.some((line) => line.startsWith('control: disconnected')),
      5_000,
      'the node to see control go',
    );
    const marker = path.join(h.root, 'w2-ran');
    channel.send(markSpawn(channel, marker));
    channel.send({ type: 'stdin-end' });
    await new Promise((r) => setTimeout(r, (FAST.controlLossGraceMs as number) + 1_500));
    expect(fs.existsSync(marker)).toBe(false);
    expect(started()).toEqual([]);
    expect(turn.closed()).toBe(true);
  });

  it('control lost while the CLI is fetched and the data connection is still closing: what waited is not handed over', async () => {
    const held = heldCache();
    h.start({ cliCache: held.cache });
    await h.main.waitFor('hello');
    const { channel } = await h.turn({ sessionKey: 'sess-w6' });
    const marker = path.join(h.root, 'w6-ran');
    channel.send(markSpawn(channel, marker));
    channel.send({ type: 'stdin-end' });
    await new Promise((r) => setTimeout(r, 200));
    // The main side stops reading that connection: the node's close cannot complete, so the frames that waited are
    // still there when the fetch ends.
    h.main.pauseChannel(channel.channelId);
    h.main.dropControl(h.credentials.nodeId);
    await waitFor(
      () => h.logs.some((line) => line.startsWith('control: disconnected')),
      5_000,
      'the node to see control go',
    );
    held.release();
    await new Promise((r) => setTimeout(r, 1_500));
    expect(fs.existsSync(marker)).toBe(false);
    expect(started()).toEqual([]);
    h.main.resumeChannel(channel.channelId);
  });

  it('a second spawn while the CLI is still being fetched is refused at once, and nothing is kept for it', async () => {
    const held = heldCache();
    h.start({ cliCache: held.cache });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-w3' });
    const marker = path.join(h.root, 'w3-ran');
    const big = 'a'.repeat(2 * 1024 * 1024);
    channel.send(markSpawn(channel, marker, [big]));
    channel.send(markSpawn(channel, marker, [big]));
    await waitFor(() => turn.closed(), 10_000, 'the node to refuse the second spawn');
    expect(errors(turn).join('\n')).toMatch(/second spawn/);
    held.release();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(fs.existsSync(marker)).toBe(false);
    expect(started()).toEqual([]);
  });

  it('counts what waits by the bytes that came off the wire — a big spawn included — and refuses past the bound', async () => {
    const held = heldCache();
    h.start({ cliCache: held.cache });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-w4' });
    const marker = path.join(h.root, 'w4-ran');
    // 12 MiB of arguments, then 80 stdin frames of 64 KiB: 17 MiB on the wire, over the 16 MiB bound. Counted by
    // their data alone (the spawn as a few bytes) it would look like 7 MiB.
    channel.send(markSpawn(channel, marker, ['a'.repeat(12 * 1024 * 1024)]));
    const chunk = toWireData(Buffer.alloc(64 * 1024, 'x'));
    for (let i = 0; i < 80; i += 1) channel.send({ type: 'stdin', data: chunk });
    await waitFor(() => turn.closed(), 15_000, 'the node to refuse the backlog');
    expect(errors(turn).join('\n')).toMatch(/too much input/);
    held.release();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(fs.existsSync(marker)).toBe(false);
    expect(started()).toEqual([]);
  });

  it('bounds the number of waiting frames too, however small', async () => {
    const held = heldCache();
    h.start({ cliCache: held.cache });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-w5' });
    const marker = path.join(h.root, 'w5-ran');
    channel.send(markSpawn(channel, marker));
    const tiny = toWireData(Buffer.from('x'));
    for (let i = 0; i < 2_000; i += 1) channel.send({ type: 'stdin', data: tiny });
    await waitFor(() => turn.closed(), 15_000, 'the node to refuse the backlog');
    expect(errors(turn).join('\n')).toMatch(/too much input/);
    held.release();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(fs.existsSync(marker)).toBe(false);
  });
});
