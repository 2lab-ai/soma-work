/**
 * The node agent's hold on the CLI processes it starts (#1528, review round 1):
 *
 * - every CLI is recorded (pid + start time) before the binary runs, and a CLI the agent cannot record never runs;
 * - a record goes only once the CLI's whole session is confirmed gone — a cleanup the executor could not see
 *   (`cleanup-blind`, an `exit` with `cleared: false`) keeps it for a later sweep;
 * - a process list that fails does not stop the agent: at startup it logs, connects, and keeps the records for the
 *   next try; when the node is revoked it still deletes the credentials and exits with the revoked code;
 * - a CLI's turn the agent confirms ended at startup is reported to the main side (`turn-ended`) after auth;
 * - the first turn into a session folder that does not exist yet runs: the executor makes it inside the work root.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toWireData } from '@soma/remote-node/frames';
import { isProcessAlive, ProcessListError, processTableAsync, sessionMembers } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AgentHarness,
  CLI,
  createAgentHarness,
  FAST,
  startRegistryWithCli,
  waitFor,
} from '../__fixtures__/agent-harness';
import type { FakeRegistry } from '../__fixtures__/fake-registry';
import { createCliProcessLedger, newRunId, processStartTime, sweepOrphanClis } from '../cli-processes';
import { readCredentials } from '../credentials';
import { EXIT_REVOKED } from '../exit-codes';
import { type RunCommand, ServiceError, uninstallService } from '../launchd';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;
const strays: number[] = [];

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-procs-')));
  registry = await startRegistryWithCli(work);
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});
beforeEach(async () => {
  h = await createAgentHarness(work, registry);
});
afterEach(async () => {
  if (fs.existsSync(h.paths.run)) fs.chmodSync(h.paths.run, 0o700);
  await h.close();
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
});

const failingList = () => Promise.reject(new ProcessListError('ps: injected failure'));

/** A process in a session of its own (setsid), carrying a turn marker — what a CLI's escaped child looks like. */
function escapedChild(marker: string): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, SOMA_NODE_TURN: marker },
  });
  child.unref();
  strays.push(child.pid as number);
  return child.pid as number;
}

/** The record a killed agent left for a turn: its CLI (the session leader) is long gone. */
let leftPid = 2 ** 22 + 4400;
function leftTurn(marker: string, sessionKey: string, turnId: string): void {
  leftPid += 1;
  createCliProcessLedger(h.paths.run).record({
    runId: newRunId(),
    pid: leftPid,
    startedAt: 'Mon Nov 30 10:00:00 2026',
    sessionKey,
    turnId,
    channelId: 'ch_left',
    marker,
    turnStartedAt: Date.now() - 5_000,
  });
}

/**
 * Wait until the launch gate `pid` has gone round its waiting loop `rounds` more times — each round ends in a `sleep`
 * child, so the gate has read its record meanwhile — or until `opened()` (it exec'd the CLI instead).
 */
async function gateRounds(pid: number, rounds: number, opened: () => boolean): Promise<void> {
  const seen = new Set<number>();
  const deadline = Date.now() + 20_000;
  while (seen.size < rounds && !opened()) {
    if (Date.now() > deadline) throw new Error(`the launch gate ${pid} did not go round its loop ${rounds} times`);
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' }).split('\n')) {
      const [child, parent, ...command] = line.trim().split(/\s+/);
      if (Number(parent) === pid && command.join(' ').endsWith('sleep')) seen.add(Number(child));
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The turn-marker scan, finding none: these helpers have no marker, and the real scan reads every process here. */
const noMarked = async () => [];

/** The turn-marker scan, seeing only `pid` (while it runs) for `marker` — the real scan's answer, without its cost. */
function markedOnly(marker: string, pid: number) {
  return async (name: string, value: string) =>
    name === 'SOMA_NODE_TURN' && value === marker && isProcessAlive(pid) ? [pid] : [];
}

describe('node agent and its CLI processes', { timeout: 60_000 }, () => {
  it('runs the first turn into a session folder that does not exist yet, made inside the work root', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    const cwd = path.join(h.credentials.workRoot, 'sessions', 'first-turn');
    expect(fs.existsSync(cwd)).toBe(false);
    channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI, turnId: channel.turnId });
    channel.send({ type: 'stdin', data: toWireData(Buffer.from('first')) });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toEqual({ type: 'exit', code: 0, signal: null, cleared: true });
    expect(turn.stdout()).toBe('first');
    expect(fs.statSync(cwd).mode & 0o777).toBe(0o700);
    expect(h.logs.join('\n')).toMatch(/made the working folder/);
  });

  it('records each CLI before its binary runs (the binary finds its record already there)', async () => {
    // Recording is slow here (the start time takes 400 ms to read): without the launch gate the binary would start
    // first and find no record.
    h.start({
      processes: {
        startTime: (pid) => {
          const until = Date.now() + 400;
          while (Date.now() < until) {
            // Busy: a slow `ps`.
          }
          return processStartTime(pid);
        },
      },
    });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    const marker = path.join(h.root, 'marker');
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'mark'),
      args: ['mark', marker, h.paths.run],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(fs.readFileSync(marker, 'utf8')).toBe('recorded');
    // The turn ended with its session confirmed gone, so its record went too.
    expect(createCliProcessLedger(h.paths.run).list()).toEqual([]);
  });

  it('never starts a CLI it cannot record — the spawn fails and the binary does not run', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    fs.chmodSync(h.paths.run, 0o500);
    const marker = path.join(h.root, 'never');
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'never'),
      args: ['mark', marker, h.paths.run],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    const errors = turn.frames.filter((f) => f.type === 'error').map((f) => (f.type === 'error' ? f.message : ''));
    expect(errors.join('\n')).toMatch(/could not record/);
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('keeps the record of a CLI whose cleanup the executor could not confirm (cleanup-blind)', async () => {
    h.start({ processes: { listSession: failingList } });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-blind', turnId: 'blind-1' });
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'blind'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toMatchObject({ cleared: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([{ sessionKey: 'sess-blind', turnId: 'blind-1' }]);
    expect(h.logs.join('\n')).toMatch(/cleanup-blind|could not confirm/);
    // Not confirmed: the main side keeps the session held, and a reconnect hello still lists the turn.
    expect(h.main.isHeld('sess-blind')).toBe(true);
    const dropped = Date.now();
    h.main.dropControl(h.credentials.nodeId);
    const hello = await h.main.waitFor('hello', (e) => e.at > dropped, 10_000);
    expect(hello.frame.liveTurns).toEqual([{ sessionKey: 'sess-blind', turnId: 'blind-1' }]);
  });

  // Bot review of #1768 at eaa5bb5e: the agent may be killed in the middle of a run.
  it('…and writes down what the CLI starts while it runs: the next agent ends the helper of a killed one', async () => {
    h.start({ processes: { findMarked: noMarked } });
    await h.main.waitFor('hello');
    const { pid, child } = await stubbornHelper('helper-1', false);
    const record = () => createCliProcessLedger(h.paths.run).list()[0] as { pid: number; noted?: unknown };
    await waitFor(() => record().noted !== undefined, 5_000, 'the helper on record');
    expect(record()).toMatchObject({ pid, noted: [[child, processStartTime(child)]] });
    expect([isProcessAlive(pid), isProcessAlive(child)]).toEqual([true, true]);
    // What the next agent does at its start, with nothing but the record.
    const left = fs.mkdtempSync(path.join(os.tmpdir(), 'left-by-an-agent-'));
    try {
      for (const name of fs.readdirSync(h.paths.run)) {
        if (name.startsWith('turn-')) fs.copyFileSync(path.join(h.paths.run, name), path.join(left, name));
      }
      const swept = await sweepOrphanClis(left, { graceMs: 200, hooks: { findMarked: noMarked } });
      expect(swept).toMatchObject({ ended: [expect.any(String)], kept: [] });
      expect([isProcessAlive(pid), isProcessAlive(child)]).toEqual([false, false]);
    } finally {
      fs.rmSync(left, { recursive: true, force: true });
    }
  });

  // Bot review of #1768 at d5034312: an agent that dies between seeing one and writing it down would leave a record that
  // counts as whole without it.
  it('… at once: it stands there before the next look, and a look that finds nothing new writes nothing', async () => {
    const record = () => createCliProcessLedger(h.paths.run).list()[0] as { noted?: unknown };
    let seen = false;
    const onRecord: boolean[] = [];
    h.start({
      processes: {
        findMarked: noMarked,
        table: async () => {
          if (seen) onRecord.push(record().noted !== undefined);
          const rows = await processTableAsync();
          seen ||= rows.some((row) => rows.some((parent) => parent.pid === row.ppid && parent.ppid === process.pid));
          return rows;
        },
      },
    });
    await h.main.waitFor('hello');
    await stubbornHelper('helper-5', false);
    await waitFor(() => onRecord.length > 0, 10_000, 'the look after the one that saw the helper');
    const file = path.join(
      h.paths.run,
      fs.readdirSync(h.paths.run).find((name) => /^turn-.*\.json$/.test(name)) as string,
    );
    const written = fs.statSync(file).ino; // each write is a new file
    await waitFor(() => onRecord.length > 4, 30_000, 'more looks');
    expect(onRecord).not.toContain(false);
    expect(fs.statSync(file).ino).toBe(written);
  });

  it('… of those that are still there: a long turn has started thousands', async () => {
    const GONE = 2 ** 22 + 99; // seen by the look, and over when it is written down
    let seen = true;
    h.start({
      processes: {
        findMarked: noMarked,
        table: async () => {
          const rows = await processTableAsync();
          const cli = rows.find((row) => row.ppid === process.pid && rows.some((child) => child.ppid === row.pid));
          return cli && seen ? [{ ...cli, pid: GONE, ppid: cli.pid }, ...rows] : rows;
        },
      },
    });
    await h.main.waitFor('hello');
    const { child } = await stubbornHelper('helper-8', false);
    const record = () => createCliProcessLedger(h.paths.run).list()[0] as { noted?: unknown };
    await waitFor(() => record().noted !== undefined, 10_000, 'the helper on record');
    seen = false;
    expect(record().noted).toEqual([[child, processStartTime(child)]]);
  });

  // Bot review of #1768 at 81d8b134.
  it('… also what a look still under way at the CLI’s end finds, as soon as it does', async () => {
    let look: () => void = () => undefined;
    const looked = new Promise<void>((resolve) => (look = resolve));
    let held = false;
    // A child of a child of this process: what the CLI has started.
    const seesHelper = (rows: ReadonlyArray<{ pid: number; ppid: number }>) =>
      rows.some((row) => rows.some((parent) => parent.pid === row.ppid && parent.ppid === process.pid));
    h.start({
      timing: { ...FAST, killGraceMs: 5_000 },
      processes: {
        findMarked: noMarked,
        table: async () => {
          const rows = await processTableAsync();
          if (!held && seesHelper(rows)) {
            held = true;
            await looked;
          }
          return rows;
        },
      },
    });
    await h.main.waitFor('hello');
    const { pid, child } = await stubbornHelper('helper-4', false);
    await waitFor(() => held, 15_000, 'a look that saw the helper');
    process.kill(pid, 'SIGKILL'); // not through the channel: that would look first
    await waitFor(() => !isProcessAlive(pid), 5_000, 'the CLI to end');
    const record = () => createCliProcessLedger(h.paths.run).list()[0] as { noted?: unknown };
    await new Promise((r) => setTimeout(r, 200));
    expect(record()).not.toHaveProperty('noted');
    look();
    await waitFor(() => record().noted !== undefined, 700, 'the helper on record at once, not with the next write');
    expect(record().noted).toEqual([[child, processStartTime(child)]]);
    expect(isProcessAlive(child)).toBe(true); // the end is still under way
    process.kill(child, 'SIGKILL');
  });

  // An agent that is killed while the executor still waits for the end leaves this record to the next one.
  it('… and before the first signal of that end: a sweep that has only the record then finds the helper too', async () => {
    h.start({ timing: { ...FAST, killGraceMs: 20_000 }, processes: { findMarked: noMarked } });
    await h.main.waitFor('hello');
    const { pid, child } = await stubbornHelper('helper-3');
    const left = fs.mkdtempSync(path.join(os.tmpdir(), 'left-by-an-agent-'));
    try {
      const record = () => createCliProcessLedger(h.paths.run).list()[0] as { noted?: unknown };
      await waitFor(() => record().noted !== undefined, 500, 'the helper on record at once');
      expect([isProcessAlive(pid), isProcessAlive(child)]).toEqual([false, true]);
      for (const name of fs.readdirSync(h.paths.run)) {
        if (name.startsWith('turn-')) fs.copyFileSync(path.join(h.paths.run, name), path.join(left, name));
      }
      const errors: string[] = [];
      const result = await sweepOrphanClis(left, {
        graceMs: 200,
        hooks: { findMarked: noMarked },
        onError: (message) => errors.push(message),
      });
      expect({ ...result, errors }).toMatchObject({ ended: [expect.any(String)], kept: [], errors: [] });
      expect(isProcessAlive(child)).toBe(false);
    } finally {
      fs.rmSync(left, { recursive: true, force: true });
    }
  });

  /** A CLI with a helper in a session of its own, without the marker, that ignores SIGTERM; `ended`: the CLI just went. */
  async function stubbornHelper(
    turnId: string,
    ended = true,
    kind = 'stubborn',
  ): Promise<{ pid: number; child: number }> {
    const { channel, turn } = await h.turn({ sessionKey: 'sess-helper', turnId });
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'helper'),
      args: ['helper', kind],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
    const pids = JSON.parse(turn.stdout()) as { pid: number; child: number };
    strays.push(pids.child);
    if (!ended) return pids;
    // The CLI goes, its helper stays and does not hear SIGTERM: the executor waits out its grace.
    channel.send({ type: 'kill', signal: 'SIGTERM' });
    await waitFor(() => !isProcessAlive(pids.pid), 15_000, 'the CLI to end');
    return pids;
  }

  it.each([
    ['its end still under way', true],
    ['still running', false],
  ])('revoked: a helper only the executor had seen is ended with the CLI, before the agent leaves: %s', async (_when, ended) => {
    const agent = h.start({ timing: { ...FAST, killGraceMs: 20_000 } });
    await h.main.waitFor('hello');
    const { pid, child } = await stubbornHelper('helper-2', ended);
    // Let the executor's own look (its output starts one) see the helper: on the record it is only once the CLI ends.
    if (!ended) await new Promise((r) => setTimeout(r, 1_500));
    expect([isProcessAlive(pid), isProcessAlive(child)]).toEqual([!ended, true]);
    h.main.revoke(h.credentials.nodeId);
    expect(await agent.done).toBe(EXIT_REVOKED);
    expect(isProcessAlive(child)).toBe(false);
  });

  // Bot review of #1768 at 5576013b: the sweep found nothing and ended, and with it the agent, before that look came in.
  it.each([
    ['', false],
    [', where the sweep could not tell what is left', true],
  ])('revoked: … also one that only a look still under way has seen%s', async (_what, blind) => {
    let look: () => void = () => undefined;
    const looked = new Promise<void>((resolve) => (look = resolve));
    let held = false;
    let looks = 0;
    const seesHelper = (rows: ReadonlyArray<{ pid: number; ppid: number }>) =>
      rows.some((row) => rows.some((parent) => parent.pid === row.ppid && parent.ppid === process.pid));
    const agent = h.start({
      timing: { ...FAST, killGraceMs: 20_000 },
      processes: {
        findMarked: async () => {
          if (blind) throw new Error('the scan failed');
          return [];
        },
        table: async () => {
          const rows = await processTableAsync();
          looks += 1;
          if (!held && seesHelper(rows)) {
            held = true;
            await looked;
          }
          return rows;
        },
      },
    });
    let left = false;
    void agent.done.then(() => (left = true));
    await h.main.waitFor('hello');
    const { pid, child } = await stubbornHelper('helper-6', false);
    await waitFor(() => held, 15_000, 'a look that saw the helper');
    process.kill(pid, 'SIGKILL'); // not through the channel: that would look first
    await waitFor(() => !isProcessAlive(pid), 5_000, 'the CLI to end');
    const before = looks;
    h.main.revoke(h.credentials.nodeId);
    // One whole pass of the sweep: it reads the list once for the pid, and three times to be sure that nothing is left.
    await waitFor(() => looks - before >= 4, 30_000, 'the sweep to have seen nothing');
    await new Promise((r) => setTimeout(r, 1_500));
    expect([left, isProcessAlive(child)]).toEqual([false, true]);
    look();
    expect(await agent.done).toBe(EXIT_REVOKED);
    expect(isProcessAlive(child)).toBe(false);
  });

  it('went blind during the turn: one answer — the exit the main side reads, the record and turn-ended all say not cleared', async () => {
    // The session listing fails once (while a kill is under way) and works after: the executor's final check came
    // out clear, but part of the cleanup was not seen. The node decides `cleared` once, and every report carries it.
    let failures = 1;
    h.start({
      processes: {
        listSession: async (sid) => {
          if (failures-- > 0) throw new ProcessListError('injected once');
          return sessionMembers(sid);
        },
      },
    });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-half', turnId: 'half-1' });
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'half'),
      args: ['tree'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
    channel.send({ type: 'kill', signal: 'SIGKILL' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toMatchObject({ cleared: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([{ sessionKey: 'sess-half' }]);
    // The main side read `cleared: false`: it keeps the session held, as the node keeps the record.
    await waitFor(() => turn.closed(), 5_000, 'the data connection to close');
    expect(h.main.isHeld('sess-half')).toBe(true);
    expect(h.main.events.filter((e) => e.type === 'turn-ended' && e.sessionKey === 'sess-half' && e.cleared)).toEqual(
      [],
    );
  });

  it('a process list that fails at startup: logged, connects anyway, the record kept for the next start', async () => {
    const leftover = spawn('sleep', ['83'], { detached: true, stdio: 'ignore' });
    const pid = leftover.pid as number;
    strays.push(pid);
    const oldRun = newRunId();
    createCliProcessLedger(h.paths.run).record({
      runId: oldRun,
      pid,
      startedAt: processStartTime(pid) as string,
      sessionKey: 'old',
      turnId: 'old-1',
      channelId: 'old',
      marker: 'marker-old',
      turnStartedAt: Date.now(),
    });
    h.start({ processes: { table: failingList, listSession: failingList } });
    await h.main.waitFor('hello');
    expect(h.logs.join('\n')).toMatch(/cannot list processes/);
    expect(
      createCliProcessLedger(h.paths.run)
        .list()
        .map((r) => r.runId),
    ).toEqual([oldRun]);
    expect(isProcessAlive(pid)).toBe(true);
  });

  it('revoked while the process list fails: the credentials are still deleted and the exit code is still revoked', async () => {
    const agent = h.start({ processes: { table: failingList, listSession: failingList } });
    await h.main.waitFor('hello');
    h.main.revoke(h.credentials.nodeId);
    expect(await agent.done).toBe(EXIT_REVOKED);
    expect(readCredentials(h.paths)).toBeUndefined();
  });

  it('reports to the main side, after auth, a turn whose CLI session it confirmed gone at startup', async () => {
    // A record left by an earlier agent whose CLI is long gone (no process holds that pid as a session id).
    createCliProcessLedger(h.paths.run).record({
      runId: newRunId(),
      pid: 2 ** 22 + 4321,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-left',
      turnId: 'left-1',
      channelId: 'ch_left',
      marker: 'marker-left',
      turnStartedAt: Date.now(),
    });
    h.start();
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-left', 15_000);
    expect(ended).toMatchObject({ turnId: 'left-1', cleared: true });
    const auth = h.main.events.find((e) => e.type === 'auth' && e.verdict === 'ok');
    expect(auth && ended.at >= auth.at).toBe(true);
    expect(createCliProcessLedger(h.paths.run).list()).toEqual([]);
  });

  it('recovery judges a turn as its end does: a child that left for a session of its own, still running, keeps the record — cleared:false, then cleared:true once it is gone', async () => {
    // What a killed agent left: the CLI (its session leader) is gone, but a child it started called setsid and still
    // runs, carrying the turn marker. Its session is not the CLI's, so only the marker finds it.
    const marker = 'marker-escaped-alive';
    const child = escapedChild(marker);
    leftTurn(marker, 'sess-escaped', 'escaped-1');
    h.start({
      // A process that outlives SIGKILL is signalled again each round until the cleanup deadline, and only then is its
      // turn left unconfirmed (`turn-end.ts`): a short deadline, so each sweep gives up in time.
      timing: { ...FAST, orphanRetryMs: 300, cleanupDeadlineMs: 1_500 },
      // It cannot be ended (signals do not land): the turn stays unconfirmed for as long as it runs.
      processes: { findMarked: markedOnly(marker, child), signal: () => undefined },
    });
    const hello = await h.main.waitFor('hello');
    expect(hello.frame.liveTurns).toEqual([{ sessionKey: 'sess-escaped', turnId: 'escaped-1' }]);
    const first = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-escaped', 15_000);
    expect(first).toMatchObject({ turnId: 'escaped-1', cleared: false });
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([{ sessionKey: 'sess-escaped' }]);
    expect(isProcessAlive(child)).toBe(true);

    process.kill(child, 'SIGKILL');
    const cleared = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-escaped' && e.cleared, 20_000);
    expect(cleared.turnId).toBe('escaped-1');
    expect(createCliProcessLedger(h.paths.run).list()).toEqual([]);
  });

  // Bot review of #1768 at 0b60db27 (P1): the turns of an earlier agent count too.
  it('a CLI an earlier agent left and nobody confirmed gone holds the next turn of its session back, no other one', async () => {
    const marker = 'marker-held';
    const child = escapedChild(marker);
    leftTurn(marker, 'sess-held', 'held-1');
    h.start({
      timing: { ...FAST, orphanRetryMs: 300, cleanupDeadlineMs: 1_500 },
      processes: { findMarked: markedOnly(marker, child), signal: () => undefined },
    });
    await h.main.waitFor('hello');
    const run = async (sessionKey: string, turnId: string) => {
      const { channel, turn } = await h.turn({ sessionKey, turnId });
      const cwd = path.join(h.credentials.workRoot, turnId);
      channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI, turnId });
      channel.send({ type: 'stdin-end' });
      await waitFor(() => turn.exit(), 20_000, `${turnId} to run`);
      return turn.exit();
    };
    await run('sess-other', 'other-1');
    const held = run('sess-held', 'held-2');
    held.catch(() => undefined); // should this test end before it is opened
    await new Promise((r) => setTimeout(r, 1_000));
    expect(h.main.count('channel')).toBe(1); // the other session's

    process.kill(child, 'SIGKILL');
    expect(await held).toMatchObject({ code: 0 });
  });

  it('… and one that a sweep found gone, though its result cannot be kept, holds back nothing', async () => {
    leftTurn('marker-gone', 'sess-gone', 'gone-1');
    const digest = createHash('sha256').update('sess-gone\0gone-1').digest('hex').slice(0, 32);
    fs.mkdirSync(path.join(h.paths.run, `ended-${digest}.json`));
    h.start({ timing: { ...FAST, orphanRetryMs: 300 }, processes: { findMarked: noMarked } });
    await h.main.waitFor('hello');
    await h.turn({ sessionKey: 'sess-gone', turnId: 'gone-2' });
    expect(h.logs.join('\n')).toContain('could not be kept');
  });

  // Bot review of #1768 at f5501e3a (P1): each waiting turn began a sweep of its own, beside the others.
  it('turns that wait for what an earlier agent left share the sweeps: one runs at a time', async () => {
    const children = new Map(['a', 'b', 'c'].map((name) => [`marker-${name}`, escapedChild(`marker-${name}`)]));
    for (const marker of children.keys()) leftTurn(marker, `sess-${marker}`, `${marker}-1`);
    let running = 0;
    let most = 0;
    h.start({
      timing: { ...FAST, orphanRetryMs: 60_000, cleanupDeadlineMs: 1_500 },
      processes: {
        // A sweep looks at one record after the other: two looks at a time are two sweeps.
        findMarked: async (_name, marker) => {
          running += 1;
          most = Math.max(most, running);
          await new Promise((r) => setTimeout(r, 20));
          running -= 1;
          const child = children.get(marker);
          return child !== undefined && isProcessAlive(child) ? [child] : [];
        },
        signal: () => undefined,
      },
    });
    await h.main.waitFor('hello');
    for (const child of children.values()) process.kill(child, 'SIGKILL');
    await waitFor(() => running === 0 && ![...children.values()].some(isProcessAlive), 5_000, 'nothing left');
    most = 0;
    const opened = [...children.keys()].map((marker) =>
      h.turn({ sessionKey: `sess-${marker}`, turnId: `${marker}-2` }),
    );
    for (const turn of opened) turn.catch(() => undefined); // should this test end before it is opened
    await Promise.all(opened);
    expect(h.main.count('channel')).toBe(3);
    expect(most).toBe(1);
  });

  it('a turn that waits when its control connection goes is not opened on the next one: its token went too', async () => {
    const marker = 'marker-token';
    const child = escapedChild(marker);
    leftTurn(marker, 'sess-token', 'token-1');
    h.start({
      timing: { ...FAST, orphanRetryMs: 300, cleanupDeadlineMs: 1_500 },
      processes: { findMarked: markedOnly(marker, child), signal: () => undefined },
    });
    await h.main.waitFor('hello');
    h.turn({ sessionKey: 'sess-token', turnId: 'token-2' }).catch(() => undefined); // nobody opens it
    await new Promise((r) => setTimeout(r, 300)); // it waits
    h.main.dropControl(h.credentials.nodeId);
    await waitFor(() => h.main.count('hello') === 2, 10_000, 'the node back');
    process.kill(child, 'SIGKILL');
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-token' && e.cleared, 20_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(h.main.count('channel')).toBe(0);
    expect(h.main.count('channel-refused')).toBe(0);
  });

  // Bot review of #1768 at cf97f8c2 (P1): whose CLI it is cannot be told.
  it('a record that cannot be read holds every turn back and says so, until it is gone', async () => {
    const damaged = path.join(h.paths.run, `turn-${newRunId()}.json`);
    fs.mkdirSync(h.paths.run, { recursive: true });
    fs.writeFileSync(damaged, '{"state":"spaw');
    h.start();
    await h.main.waitFor('hello');
    const opened = h.turn({ sessionKey: 'sess-any', turnId: 'any-1' });
    opened.catch(() => undefined); // should this test end before it is opened
    await waitFor(() => h.logs.some((line) => line.startsWith(damaged)), 10_000, 'the log to name the file');
    await new Promise((r) => setTimeout(r, 500));
    expect(h.main.count('channel')).toBe(0);
    const named = h.logs.filter((line) => line.startsWith(`${damaged} cannot be read (`));
    expect(named).toEqual([expect.stringContaining('Remove it once no Claude CLI of an earlier turn runs here')]);
    fs.rmSync(damaged);
    const { channel, turn } = await opened;
    const cwd = path.join(h.credentials.workRoot, 'any-1');
    channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI, turnId: 'any-1' });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to run');
    expect(turn.exit()).toMatchObject({ code: 0 });
  });

  it('a sweep that fails as a whole (the records cannot be read) is tried again', async () => {
    const marker = 'marker-unread';
    const child = escapedChild(marker);
    leftTurn(marker, 'sess-unread', 'unread-1');
    h.start({
      timing: { ...FAST, orphanRetryMs: 300, cleanupDeadlineMs: 1_500 },
      processes: { findMarked: markedOnly(marker, child), signal: () => undefined },
    });
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-unread' && !e.cleared, 15_000);
    // A file in the place of their folder.
    fs.renameSync(h.paths.run, `${h.paths.run}.away`);
    fs.writeFileSync(h.paths.run, '');
    process.kill(child, 'SIGKILL');
    await waitFor(() => h.logs.some((line) => /^sweep: .*ENOTDIR/.test(line)), 10_000, 'a sweep to fail');
    fs.rmSync(h.paths.run);
    fs.renameSync(`${h.paths.run}.away`, h.paths.run);
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-unread' && e.cleared, 20_000);
  });

  it('an ack of an older report (cleared:false) does not drop the newer one (cleared:true) for the same turn', async () => {
    const marker = 'marker-late-ack';
    const child = escapedChild(marker);
    leftTurn(marker, 'sess-late-ack', 'late-1');
    h.main.ackTurnEnded(false);
    h.start({
      // As above: signals do not land, and a short cleanup deadline lets each sweep give up in time.
      timing: { ...FAST, orphanRetryMs: 300, cleanupDeadlineMs: 1_500 },
      processes: { findMarked: markedOnly(marker, child), signal: () => undefined },
    });
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-late-ack' && !e.cleared, 15_000);
    process.kill(child, 'SIGKILL');
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-late-ack' && e.cleared, 20_000);
    // The main side's answer to the first report arrives only now.
    h.main.sendControl(h.credentials.nodeId, {
      type: 'turn-ended-ack',
      sessionKey: 'sess-late-ack',
      turnId: 'late-1',
      cleared: false,
    });
    await new Promise((r) => setTimeout(r, 300));
    const dropped = Date.now();
    h.main.dropControl(h.credentials.nodeId);
    const again = await h.main.waitFor(
      'turn-ended',
      (e) => e.sessionKey === 'sess-late-ack' && e.cleared && e.at > dropped,
      15_000,
    );
    expect(again.turnId).toBe('late-1');
  });

  it('records each CLI with its turn marker and when its turn started — what recovery judges the turn by', async () => {
    h.start();
    await h.main.waitFor('hello');
    const before = Date.now();
    const { channel, turn } = await h.turn({ sessionKey: 'sess-marked', turnId: 'marked-1' });
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'marked'),
      args: ['marker'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    const line = await waitFor(() => turn.stdout().split('\n')[0] || undefined, 15_000, 'the CLI to report');
    const { pid, marker } = JSON.parse(line) as { pid: number; marker: string };
    expect(marker).toMatch(/^[0-9a-f]{32}$/);
    const [record] = createCliProcessLedger(h.paths.run).list();
    expect(record).toMatchObject({ state: 'spawned', pid, marker, sessionKey: 'sess-marked', turnId: 'marked-1' });
    if (record.state !== 'spawned') throw new Error('not recorded as spawned');
    expect(record.turnStartedAt).toBeGreaterThanOrEqual(before);
    expect(record.turnStartedAt).toBeLessThanOrEqual(Date.now());
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
  });

  it('recovery ends a child that left for a session of its own (found by the turn marker) before it says cleared', async () => {
    const marker = 'marker-escaped-ended';
    const child = escapedChild(marker);
    leftTurn(marker, 'sess-escaped-2', 'escaped-2');
    h.start({ processes: { findMarked: markedOnly(marker, child) } });
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-escaped-2', 20_000);
    expect(ended).toMatchObject({ turnId: 'escaped-2', cleared: true });
    expect(isProcessAlive(child)).toBe(false);
    expect(createCliProcessLedger(h.paths.run).list()).toEqual([]);
  });

  it('uninstall while a foreground run holds the agent home: refused, nothing deleted, and the run keeps working', async () => {
    h.start();
    await h.main.waitFor('hello');
    const before = fs.readdirSync(h.paths.home, { recursive: true }).map(String).sort();
    const notLoaded: RunCommand = (_command, args) =>
      args[0] === 'print' ? { status: 113, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' };
    const error = await uninstallService({
      paths: h.paths,
      userHome: h.userHome,
      uid: 501,
      run: notLoaded,
      sleep: async () => undefined,
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect((error as Error).message).toMatch(/is running/);
    for (const kept of ['credentials.json', 'owned.json', 'run/agent.lock']) {
      expect(fs.existsSync(path.join(h.paths.home, kept)), kept).toBe(true);
    }
    expect(fs.readdirSync(h.paths.home, { recursive: true }).map(String).sort()).toEqual(before);
    // The run goes on: a turn after the refused uninstall runs as before.
    const { channel, turn } = await h.turn();
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'after-uninstall'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin', data: toWireData(Buffer.from('still here')) });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.stdout()).toBe('still here');
  });

  it('`run` is a link out of the agent home: the agent does not start — no lock, nothing written where it points', async () => {
    const outside = path.join(h.root, 'outside-run');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'someone else’s');
    fs.rmSync(h.paths.run, { recursive: true, force: true });
    fs.symlinkSync(outside, h.paths.run);
    const agent = h.start();
    const code = await Promise.race([agent.done, new Promise((r) => setTimeout(() => r('still running'), 10_000))]);
    expect(code).not.toBe('still running');
    expect(code).not.toBe(0);
    expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('someone else’s');
    expect(h.main.count('hello')).toBe(0);
    expect(h.logs.join('\n')).toMatch(/link/);
  });

  it('`cli` (where the agent keeps the CLI it fetches) is a link out of the agent home: the agent does not start', async () => {
    const outside = path.join(h.root, 'outside-cli');
    fs.mkdirSync(outside);
    fs.rmSync(h.paths.cliCache, { recursive: true, force: true });
    fs.symlinkSync(outside, h.paths.cliCache);
    const agent = h.start();
    const code = await Promise.race([agent.done, new Promise((r) => setTimeout(() => r('still running'), 10_000))]);
    expect(code).not.toBe('still running');
    expect(code).not.toBe(0);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(h.main.count('hello')).toBe(0);
  });

  it('a turn whose result cannot be kept on disk keeps its CLI record — the exit and every later sweep alike', async () => {
    h.start({ timing: { ...FAST, orphanRetryMs: 200 } });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-unkept', turnId: 'unkept-1' });
    // Where this turn's result would be written, a folder: the write fails.
    const digest = createHash('sha256').update('sess-unkept\0unkept-1').digest('hex').slice(0, 32);
    fs.mkdirSync(path.join(h.paths.run, `ended-${digest}.json`));
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'unkept'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    // A few retry sweeps later the turn is still confirmed gone each time, and still not kept: the record stays.
    await waitFor(() => h.logs.filter((l) => l.includes('could not be kept')).length >= 2, 15_000, 'two retry sweeps');
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([{ sessionKey: 'sess-unkept' }]);
    // Bot review of #1768 at 3f3a7689: that record does not hold up the card, of which nothing runs here any more.
    await h.turn({ sessionKey: 'sess-unkept', turnId: 'unkept-2' });
  });

  // Bot review of #1768 at d5034312: the executor has confirmed it, and no later look has to say it again.
  it('… and its card goes on at once, though every later look at the processes fails', async () => {
    let ended = false;
    const findMarked = async () => {
      if (ended) throw new Error('the scan failed');
      return [];
    };
    h.start({ timing: { ...FAST, orphanRetryMs: 200 }, processes: { findMarked } });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-unkept', turnId: 'unkept-3' });
    const digest = createHash('sha256').update('sess-unkept\0unkept-3').digest('hex').slice(0, 32);
    fs.mkdirSync(path.join(h.paths.run, `ended-${digest}.json`));
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'unkept'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit() && turn.closed(), 15_000, 'the turn to end');
    ended = true;
    expect(turn.exit()).toMatchObject({ cleared: true });
    await h.turn({ sessionKey: 'sess-unkept', turnId: 'unkept-4' });
    const kept = createCliProcessLedger(h.paths.run).list();
    expect(kept.filter((one) => one.state === 'spawned')).toMatchObject([{ turnId: 'unkept-3' }]);
  });

  it('the launch gate opens only on its own run’s record — never on an earlier turn’s record that names the same pid', async () => {
    h.start();
    await h.main.waitFor('hello');
    const gate = path.join(h.paths.run, 'launch-gate.sh');
    const ran = path.join(h.root, 'gate-ran-own');
    const cli = path.join(h.root, 'gate-cli-own.sh');
    fs.writeFileSync(cli, `#!/bin/sh\necho ran > "${ran}"\n`, { mode: 0o755 });
    const ownRun = 'c'.repeat(32);
    const child = spawn(gate, [], {
      env: { PATH: process.env.PATH, SOMA_AGENT_RUN_DIR: h.paths.run, SOMA_AGENT_RUN_ID: ownRun, SOMA_AGENT_CLI: cli },
      stdio: 'ignore',
    });
    strays.push(child.pid as number);
    const pid = child.pid as number;
    const ledger = createCliProcessLedger(h.paths.run);
    // An earlier turn's record, kept (not confirmed ended), names the pid the OS has just given this CLI.
    ledger.record({
      runId: 'd'.repeat(32),
      pid,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-earlier',
      turnId: 'earlier-1',
      channelId: 'ch_earlier',
      marker: 'marker-earlier',
      turnStartedAt: Date.now() - 60_000,
    });
    // The gate has read its own record (none yet) more than once since: it has not opened.
    await gateRounds(pid, 2, () => fs.existsSync(ran));
    expect(fs.existsSync(ran)).toBe(false);
    // Its own run's record: now it execs.
    ledger.record({
      runId: ownRun,
      pid,
      startedAt: processStartTime(pid) as string,
      sessionKey: 'sess-own',
      turnId: 'own-1',
      channelId: 'ch_own',
      marker: 'marker-own',
      turnStartedAt: Date.now(),
    });
    await waitFor(() => fs.existsSync(ran), 5_000, 'the gate to exec the CLI');
    // Both records stay, each its own.
    expect(
      ledger
        .list()
        .map((r) => r.sessionKey)
        .sort(),
    ).toEqual(['sess-earlier', 'sess-own']);
  });

  it('the launch gate execs the CLI only once its record exists — not while the turn is only preparing', async () => {
    h.start();
    await h.main.waitFor('hello');
    const gate = path.join(h.paths.run, 'launch-gate.sh');
    expect(fs.statSync(gate).mode & 0o777).toBe(0o700);
    const ran = path.join(h.root, 'gate-ran');
    const cli = path.join(h.root, 'gate-cli.sh');
    fs.writeFileSync(cli, `#!/bin/sh\necho "$@" > "${ran}"\n`, { mode: 0o755 });
    const runId = newRunId();
    const ledger = createCliProcessLedger(h.paths.run);
    ledger.prepare({ runId, sessionKey: 'sess-gate', turnId: 'gate-1', channelId: 'ch_gate' });
    const child = spawn(gate, ['a', 'b'], {
      env: { PATH: process.env.PATH, SOMA_AGENT_RUN_DIR: h.paths.run, SOMA_AGENT_RUN_ID: runId, SOMA_AGENT_CLI: cli },
      stdio: 'ignore',
    });
    strays.push(child.pid as number);
    // The gate has read its record (still preparing) more than once: it has not opened.
    await gateRounds(child.pid as number, 2, () => fs.existsSync(ran));
    expect(fs.existsSync(ran)).toBe(false);
    ledger.record({
      runId,
      pid: child.pid as number,
      startedAt: processStartTime(child.pid as number) as string,
      sessionKey: 'sess-gate',
      turnId: 'gate-1',
      channelId: 'ch_gate',
      marker: 'marker-gate',
      turnStartedAt: Date.now(),
    });
    await waitFor(() => fs.existsSync(ran), 5_000, 'the gate to exec the CLI');
    expect(fs.readFileSync(ran, 'utf8')).toBe('a b\n');
    ledger.remove(runId);
  });

  it('the launch gate starts nothing without a run id', async () => {
    h.start();
    await h.main.waitFor('hello');
    const ran = path.join(h.root, 'gate-ran-none');
    const cli = path.join(h.root, 'gate-cli-none.sh');
    fs.writeFileSync(cli, `#!/bin/sh\necho ran > "${ran}"\n`, { mode: 0o755 });
    for (const runId of ['', '../x']) {
      const child = spawn(path.join(h.paths.run, 'launch-gate.sh'), [], {
        env: { PATH: process.env.PATH, SOMA_AGENT_RUN_DIR: h.paths.run, SOMA_AGENT_RUN_ID: runId, SOMA_AGENT_CLI: cli },
        stdio: 'ignore',
      });
      strays.push(child.pid as number);
      const began = Date.now();
      const code = await new Promise<number | null>((resolve) => child.once('exit', (c) => resolve(c)));
      expect(code, runId).toBe(70);
      // At once — it does not wait for a record that could never be its own.
      expect(Date.now() - began, runId).toBeLessThan(10_000);
    }
    expect(fs.existsSync(ran)).toBe(false);
  });
});
