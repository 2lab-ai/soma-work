/**
 * Bot review of #1768 at 81d8b134 — the disk is full when the names of what a CLI had started are to go into the turn's
 * record, and the agent may be restarted before the turn's end is confirmed. The record then does not count as whole:
 * this agent knows them still and ends them, a later one does not take the turn as over.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isProcessAlive, processTableAsync } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({
  full: false,
  /** Full for the marks alone, which are made again behind a record with names. */
  noMarks: false,
  /** How often a turn's record was written. */
  writes: 0,
  /** What happens right before and right after a record with names is written. */
  at: undefined as ((when: 'before' | 'after') => void) | undefined,
}));
vi.mock('../fs-util', async (original) => {
  const real = await original<typeof import('../fs-util')>();
  return {
    ...real,
    writeFileAtomic: (file: string, data: string, mode: number) => {
      const names = /turn-[0-9a-f]{32}/.test(file) && data.includes('"noted"');
      // Full from the first name on: a CLI whose record cannot be written does not start.
      if (disk.full && names) {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      if (/turn-[0-9a-f]{32}/.test(file)) disk.writes += 1;
      if (names) disk.at?.('before');
      real.writeFileAtomic(file, data, mode);
      if (names) disk.at?.('after');
      // The mark is made in this same step: it finds no room.
      if (names && disk.noMarks) {
        fs.chmodSync(path.dirname(file), 0o500);
        setImmediate(() => fs.chmodSync(path.dirname(file), 0o700));
      }
    },
  };
});

import {
  type AgentHarness,
  CLI,
  createAgentHarness,
  FAST,
  startRegistryWithCli,
  waitFor,
} from '../__fixtures__/agent-harness';
import type { FakeRegistry } from '../__fixtures__/fake-registry';
import { createCliProcessLedger, sweepOrphanClis } from '../cli-processes';
import { EXIT_REVOKED } from '../exit-codes';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;
let left: string;
let helper: number | undefined;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-full-disk-')));
  registry = await startRegistryWithCli(work);
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});
beforeEach(async () => {
  disk.full = false;
  disk.noMarks = false;
  h = await createAgentHarness(work, registry);
  left = fs.mkdtempSync(path.join(work, 'left-'));
});
afterEach(async () => {
  disk.full = false;
  await h.close();
  if (helper !== undefined && isProcessAlive(helper)) process.kill(helper, 'SIGKILL');
  helper = undefined; // the next case may start none, and that pid be another program's
});

it('the record says that it lacks the names, a later agent keeps it, and this one ends what they name', async () => {
  disk.full = true;
  const findMarked = async () => []; // the helper has no marker, and the real scan reads every process here
  h.start({ timing: { ...FAST, killGraceMs: 2_500 }, processes: { findMarked } });
  await h.main.waitFor('hello');
  const { channel, turn } = await h.turn({ sessionKey: 'sess-full', turnId: 'full-1' });
  channel.send({
    type: 'spawn',
    cwd: path.join(h.credentials.workRoot, 'full'),
    args: ['helper', 'stubborn'],
    env: {},
    cliVersion: CLI,
    turnId: channel.turnId,
  });
  await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
  const { child } = JSON.parse(turn.stdout()) as { child: number };
  helper = child;
  const records = () => fs.readdirSync(h.paths.run).filter((name) => name.startsWith('turn-'));
  // While the CLI runs: the agent may be killed then, too.
  await waitFor(() => records().every((name) => !name.endsWith('.named')), 5_000, 'the record marked');
  channel.send({ type: 'kill', signal: 'SIGTERM' });
  await new Promise((r) => setTimeout(r, 300));
  expect(records()).toHaveLength(1);
  expect(isProcessAlive(child)).toBe(true);

  // An agent that starts now, on what this one would leave: it cannot see the helper, and does not say it is over.
  for (const name of records()) fs.copyFileSync(path.join(h.paths.run, name), path.join(left, name));
  expect(await sweepOrphanClis(left, { graceMs: 200, hooks: { findMarked } })).toMatchObject({
    kept: [expect.any(String)],
    cleared: [],
  });
  expect(isProcessAlive(child)).toBe(true);

  // Said once, not at every try to write them.
  await new Promise((r) => setTimeout(r, 300));
  expect(h.logs.filter((line) => line.includes('cannot add what its CLI had started'))).toHaveLength(1);

  disk.full = false;
  await waitFor(() => turn.exit(), 15_000, 'the turn to end');
  expect(turn.exit()).toMatchObject({ cleared: true });
  expect(isProcessAlive(child)).toBe(false);
  expect(records()).toEqual([]);
}, 60_000);

// Bot review of #1768 at 839d1617: the new names are there, and what says that they are whole finds no room.
// Nobody can keep root from making it.
it.skipIf(process.getuid?.() === 0)(
  'a mark that cannot be made again ends nothing: this agent goes on and ends the helper, a later one keeps the record',
  async () => {
    disk.noMarks = true;
    const findMarked = async () => [];
    h.start({ timing: { ...FAST, orphanRetryMs: 300 }, processes: { findMarked } });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-full', turnId: 'full-6' });
    const cwd = path.join(h.credentials.workRoot, 'full');
    channel.send({ type: 'spawn', cwd, args: ['helper'], env: {}, cliVersion: CLI, turnId: 'full-6' });
    await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
    const { pid, child } = JSON.parse(turn.stdout()) as { pid: number; child: number };
    helper = child;
    const files = () => fs.readdirSync(h.paths.run).filter((name) => name.startsWith('turn-'));
    const file = (end: string) => path.join(h.paths.run, files().find((name) => name.endsWith(end)) ?? 'none');
    await waitFor(() => files().length === 1 && h.logs.some((line) => line.includes('EACCES')), 15_000, 'no mark');
    expect([isProcessAlive(pid), isProcessAlive(child), turn.exit()]).toEqual([true, true, undefined]);
    // An agent that starts now, on what this one would leave.
    fs.copyFileSync(file('.json'), path.join(left, path.basename(file('.json'))));
    const record = createCliProcessLedger(left).list()[0];
    expect(record).toMatchObject({ noted: [[child, expect.any(String)]] });
    const later = { graceMs: 200, hooks: { findMarked, table: async () => [], listSession: async () => [] } };
    expect(await sweepOrphanClis(left, later)).toMatchObject({ kept: [record.runId], cleared: [] });

    channel.send({ type: 'kill', signal: 'SIGKILL' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toMatchObject({ cleared: true });
    expect(isProcessAlive(child)).toBe(false);
    await waitFor(() => files().length === 0, 5_000, 'its record gone');
  },
  60_000,
);

// Bot review of #1768 at 839d1617: no record names this helper, and nobody may be left who knows it.
it('revoked while the disk is full: a helper that could not be written down is ended before the agent leaves', async () => {
  disk.full = true;
  const agent = h.start({ timing: { ...FAST, killGraceMs: 20_000 }, processes: { findMarked: async () => [] } });
  await h.main.waitFor('hello');
  const { channel, turn } = await h.turn({ sessionKey: 'sess-full', turnId: 'full-7' });
  const cwd = path.join(h.credentials.workRoot, 'full');
  channel.send({ type: 'spawn', cwd, args: ['helper', 'stubborn'], env: {}, cliVersion: CLI, turnId: 'full-7' });
  await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
  const { child } = JSON.parse(turn.stdout()) as { child: number };
  helper = child;
  const records = () => fs.readdirSync(h.paths.run).filter((name) => name.startsWith('turn-'));
  await waitFor(() => records().length === 1, 15_000, 'the helper seen, and no room for it');
  expect(createCliProcessLedger(h.paths.run).list()[0]).not.toHaveProperty('noted');
  expect(isProcessAlive(child)).toBe(true);
  h.main.revoke(h.credentials.nodeId);
  expect(await agent.done).toBe(EXIT_REVOKED);
  expect(isProcessAlive(child)).toBe(false);
}, 60_000);

// Bot review of #1768 at d774c3ff: the names before these would count as whole, and the helper just seen is not in them.
it.each([
  ['before the new names are in it', 'before', false],
  ['before it counts as whole again', 'after', false],
  ['once it does', undefined, true],
] as const)(
  'an agent killed while it writes a helper down, %s: does the next one say that the turn is over',
  async (_when, killed, over) => {
    const dir = fs.mkdtempSync(path.join(work, 'killed-'));
    const ledger = createCliProcessLedger(dir);
    const run = {
      runId: 'a'.repeat(32),
      pid: 2 ** 22 + 4242,
      startedAt: 'T1',
      marker: 'marker-killed',
      turnStartedAt: 1,
    };
    const record = { ...run, sessionKey: 'sess-killed', turnId: 'killed-1', channelId: 'c' };
    ledger.record(record);
    const asItIs = () => fs.cpSync(dir, h.paths.run, { recursive: true });
    disk.at = (when) => {
      if (when === killed) asItIs();
    };
    expect(ledger.addNoted({ ...record, noted: [[2 ** 22 + 4243, 'T9']] })).toBeUndefined();
    disk.at = undefined;
    if (!killed) asItIs();
    h.start({ processes: { findMarked: async () => [] } });
    const end = await h.main.waitFor('turn-ended', undefined, 30_000);
    expect(end).toMatchObject({ turnId: 'killed-1', cleared: over });
  },
  60_000,
);

// Bot review of #1768 at dc6ef0bb: to write a record is to take its mark away first, and a full disk keeps it away.
it.each([
  ['a helper on record', 'helper'],
  ['none', 'marker'],
])(
  'an end that adds nothing leaves the record as it is (%s): a later agent takes the turn for over',
  async (_what, cli) => {
    const findMarked = async () => [];
    h.start({ timing: { ...FAST, orphanRetryMs: 600_000 }, processes: { findMarked } });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-full', turnId: 'full-5' });
    // Its result finds no room either, so the record stays.
    const digest = createHash('sha256').update('sess-full\0full-5').digest('hex').slice(0, 32);
    fs.mkdirSync(path.join(h.paths.run, `ended-${digest}.json`));
    const cwd = path.join(h.credentials.workRoot, 'full');
    channel.send({ type: 'spawn', cwd, args: [cli], env: {}, cliVersion: CLI, turnId: 'full-5' });
    await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
    if (cli === 'helper') helper = (JSON.parse(turn.stdout()) as { child: number }).child;
    const record = () =>
      JSON.parse(fs.readFileSync(path.join(h.paths.run, files().find((name) => name.endsWith('.json')) ?? ''), 'utf8'));
    const files = () => fs.readdirSync(h.paths.run).filter((name) => name.startsWith('turn-'));
    const names = cli === 'helper' ? 1 : undefined;
    await waitFor(() => files().length === 2 && record().noted?.length === names, 15_000, 'the record');
    const before = disk.writes;
    channel.send({ type: 'kill', signal: 'SIGKILL' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(disk.writes).toBe(before);
    for (const name of files()) fs.copyFileSync(path.join(h.paths.run, name), path.join(left, name));
    expect(await sweepOrphanClis(left, { graceMs: 200, hooks: { findMarked } })).toMatchObject({ kept: [] });
  },
  60_000,
);

// The watch of #1768: a helper that could not be written down, and ends before the disk has room again.
it('once the disk has room again the record lacks nothing, though that helper is gone', async () => {
  let confirm: () => void = () => undefined;
  const confirmed = new Promise<void>((resolve) => (confirm = resolve));
  let held = false;
  const findMarked = async () => {
    if (held) await confirmed;
    return [];
  };
  disk.full = true;
  h.start({ timing: { ...FAST, killGraceMs: 2_500 }, processes: { findMarked } });
  await h.main.waitFor('hello');
  const { channel, turn } = await h.turn({ sessionKey: 'sess-full', turnId: 'full-2' });
  channel.send({
    type: 'spawn',
    cwd: path.join(h.credentials.workRoot, 'full'),
    args: ['helper', 'stubborn'],
    env: {},
    cliVersion: CLI,
    turnId: channel.turnId,
  });
  await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
  const { pid, child } = JSON.parse(turn.stdout()) as { pid: number; child: number };
  helper = child;
  const records = () => fs.readdirSync(h.paths.run).filter((name) => name.startsWith('turn-'));
  const whole = () => records().some((name) => name.endsWith('.named'));
  await waitFor(() => !whole(), 5_000, 'the record marked');
  process.kill(child, 'SIGKILL');
  await waitFor(() => !isProcessAlive(child), 5_000, 'the helper to end');
  disk.full = false;
  held = true; // the end of the CLI stays under way, for a look at its record
  try {
    process.kill(pid, 'SIGKILL');
    await waitFor(whole, 5_000, 'the record written');
    expect(records()).toHaveLength(2);
  } finally {
    confirm();
  }
  await waitFor(() => turn.exit(), 15_000, 'the turn to end');
  expect(turn.exit()).toMatchObject({ cleared: true });
}, 60_000);

// Bot review of #1768 at 3f3a7689: a later agent would take the record for whole, and the helper would run on beside the
// card's next turn.
it('where not even that can be marked, the turn ends at once: this agent still knows what it has started', async () => {
  const findMarked = async () => [];
  let look: () => void = () => undefined;
  const mayLook = new Promise<void>((resolve) => (look = resolve));
  const table = () => mayLook.then(processTableAsync);
  h.start({ timing: { ...FAST, orphanRetryMs: 200 }, processes: { findMarked, table } });
  await h.main.waitFor('hello');
  const { channel, turn } = await h.turn({ sessionKey: 'sess-full', turnId: 'full-3' });
  channel.send({
    type: 'spawn',
    cwd: path.join(h.credentials.workRoot, 'full'),
    args: ['helper', 'stubborn'],
    env: {},
    cliVersion: CLI,
    turnId: channel.turnId,
  });
  await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
  const { pid, child } = JSON.parse(turn.stdout()) as { pid: number; child: number };
  helper = child;
  // A folder in the mark's place: it cannot be removed as a file, by nobody.
  const mark = path.join(h.paths.run, fs.readdirSync(h.paths.run).find((name) => name.endsWith('.named')) as string);
  fs.rmSync(mark);
  fs.mkdirSync(mark);
  look();
  try {
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toMatchObject({ cleared: true });
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    expect(turn.frames.filter((frame) => frame.type === 'error')).toEqual([
      { type: 'error', message: expect.stringContaining('cannot write down what the turn has started') },
    ]);
  } finally {
    fs.rmdirSync(mark);
  }
  await waitFor(() => turn.closed(), 5_000, 'the connection to close');
  const next = await h.turn({ sessionKey: 'sess-full', turnId: 'full-4' });
  const cwd = path.join(h.credentials.workRoot, 'full');
  next.channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI, turnId: 'full-4' });
  next.channel.send({ type: 'stdin-end' });
  await waitFor(() => next.turn.exit(), 15_000, 'the card to go on');
}, 60_000);
