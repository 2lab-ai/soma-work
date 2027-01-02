/**
 * The CLI processes the agent started, written down so that a later agent can end them (#1528 — the item RN-1 left):
 * when the agent itself dies (crash, kill -9, reboot of the agent only) the detached CLI groups it started have no one
 * to end them. Each record keeps the pid and the process's start time; at startup the agent ends every recorded group
 * whose pid still runs with that start time, and leaves alone a pid the OS has since given to another process.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isProcessAlive, ProcessListError } from '@soma/remote-node/process-tree';
import { MIN_CONFIRMATION_SCANS } from '@soma/remote-node/turn-end';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentLockError,
  acquireAgentLock,
  type CliProcessRecord,
  createCliProcessLedger,
  lockOwnerState,
  type ProcessHooks,
  processStartTime,
  type SeenRun,
  sweepOrphanClis,
} from '../cli-processes';

/** When the recorded turns' CLIs started (a process older than that is not the turn's). */
const T0_MS = Date.now() - 1_000;
/**
 * The marker scan, finding nothing: these tests are about the CLI's session on real processes. (The scan's own rule —
 * an unreadable same-user orphan started during the turn makes it incomplete — is RN-1's, tested there; on a busy
 * machine such orphans appear every few seconds.)
 */
const noMarked = async (): Promise<number[]> => [];
/** A run id (each turn's record is named by one). */
const run = (n: number) => n.toString(16).padStart(32, '0');
/** A process-list row of a stand-in process table (`started`: its start time, which with the pid names a process). */
const row = (pid: number, started: string) => ({ pid, ppid: 1, state: 'S', started, command: 'x' });
/** A process's start time as the process list has it. */
const listedStart = (pid: number) => processStartTime(pid, 'UTC') as string;
/**
 * The sweep's pause between rounds, as a real (short) timer: the cleanup loop yields to the event loop as it does in
 * production, instead of spinning on resolved promises until its deadline.
 */
const shortSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 5)));
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function runDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-run-'));
  dirs.push(dir);
  return dir;
}

/** A detached group like the executor's CLI: a shell (the leader) with two `sleep` children. */
function detachedTree(): { leader: number } {
  const child = spawn('sh', ['-c', 'sleep 71 & sleep 72 & echo $!; wait'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  return { leader: child.pid as number };
}

async function waitFor(probe: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (probe()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return probe();
}

function groupMembers(pgid: number): number[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((cols) => cols.length === 2 && cols[1] === pgid)
    .map((cols) => cols[0]);
}

describe('CLI process ledger', { timeout: 30_000 }, () => {
  it('reads a process start time, and none for a pid that does not run', () => {
    expect(processStartTime(process.pid)).toMatch(/\d{4}/);
    expect(processStartTime(2 ** 22 + 12345)).toBeUndefined();
  });

  it('records, lists and removes CLI processes in owner-only files', () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    expect(ledger.list()).toEqual([]);
    ledger.record({
      runId: run(4242),
      pid: 4242,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 's1',
      turnId: 't1',
      channelId: 'c1',
      marker: 'm-c1',
      turnStartedAt: T0_MS,
    });
    expect(ledger.list()).toEqual([
      {
        state: 'spawned',
        runId: run(4242),
        pid: 4242,
        startedAt: 'Mon Nov 30 10:00:00 2026',
        sessionKey: 's1',
        turnId: 't1',
        channelId: 'c1',
        marker: 'm-c1',
        turnStartedAt: T0_MS,
        named: true,
      },
    ]);
    const file = `turn-${run(4242)}.json`;
    expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    ledger.remove(run(4242));
    expect(ledger.list()).toEqual([]);
  });

  it('two generations of one pid keep apart: a later turn whose CLI got the pid of an earlier, unconfirmed one', () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    const earlier = {
      runId: 'a'.repeat(32),
      pid: 4300,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 's-old',
      turnId: 't-old',
      channelId: 'c-old',
      marker: 'm-old',
      turnStartedAt: T0_MS,
    };
    // Kept: that turn is not confirmed ended. Then the OS gives its pid to the next turn's CLI.
    ledger.record(earlier);
    ledger.record({
      ...earlier,
      runId: 'b'.repeat(32),
      startedAt: 'Mon Nov 30 11:00:00 2026',
      sessionKey: 's-new',
      turnId: 't-new',
      channelId: 'c-new',
      marker: 'm-new',
    });
    expect(
      ledger
        .list()
        .map((r) => r.sessionKey)
        .sort(),
    ).toEqual(['s-new', 's-old']);
    // Each goes by its own run: the later turn's end leaves the earlier record as it was.
    ledger.remove('b'.repeat(32));
    expect(ledger.list()).toMatchObject([{ sessionKey: 's-old', turnId: 't-old', marker: 'm-old' }]);
  });

  it('throws when it cannot record (the caller must not start the CLI), and never records an unknown start time', () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    expect(() =>
      ledger.record({
        runId: run(4243),
        pid: 4243,
        startedAt: '',
        sessionKey: 's',
        turnId: 't',
        channelId: 'c',
        marker: 'm-c',
        turnStartedAt: T0_MS,
      }),
    ).toThrow(/start time/);
    // Nor one without its turn marker: recovery could not find what left the CLI's session.
    expect(() =>
      ledger.record({
        runId: run(4243),
        pid: 4243,
        startedAt: 'T0',
        sessionKey: 's',
        turnId: 't',
        channelId: 'c',
        marker: '',
        turnStartedAt: T0_MS,
      }),
    ).toThrow(/marker/);
    fs.chmodSync(dir, 0o500);
    try {
      expect(() =>
        ledger.record({
          runId: run(4243),
          pid: 4243,
          startedAt: 'Mon Nov 30 10:00:00 2026',
          sessionKey: 's',
          turnId: 't',
          channelId: 'c',
          marker: 'm-c',
          turnStartedAt: T0_MS,
        }),
      ).toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(ledger.list()).toEqual([]);
  });

  describe('what on record may be a CLI of a session that still runs', () => {
    const spawned = (n: number, sessionKey: string) => ({
      runId: run(n),
      pid: 4_242,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey,
      turnId: 't',
      channelId: 'c',
      marker: 'm',
      turnStartedAt: T0_MS,
    });
    const fileOf = (dir: string, n: number) => path.join(dir, `turn-${run(n)}.json`);

    it('one that started, of that session: until its record goes. Not one that never did, nor another session’s', () => {
      const dir = runDir();
      const ledger = createCliProcessLedger(dir);
      ledger.prepare({ runId: run(1), sessionKey: 'a', turnId: 't', channelId: 'c' });
      ledger.record(spawned(2, 'b'));
      expect(ledger.leftFor('a')).toBeUndefined();
      expect(ledger.leftFor('b')).toBe('cli');
      ledger.remove(run(2));
      expect(ledger.leftFor('b')).toBeUndefined();
    });

    // Bot review of #1768 at 798dd1c6: 32 turns may wait, and each asks ten times a second at first.
    it('many that ask together share one look, and a record written here is in it at once', () => {
      const dir = runDir();
      const ledger = createCliProcessLedger(dir);
      ledger.record(spawned(1, 'a'));
      expect(ledger.leftFor('a', 60_000)).toBe('cli');
      fs.rmSync(fileOf(dir, 1)); // behind its back: only a new look sees that
      expect(ledger.leftFor('a', 60_000)).toBe('cli');
      expect(ledger.leftFor('b', 60_000)).toBeUndefined();
      ledger.record(spawned(2, 'b'));
      expect(ledger.leftFor('b', 60_000)).toBe('cli');
      fs.rmSync(fileOf(dir, 2));
      expect(ledger.leftFor('b')).toBeUndefined();
    });

    // Bot review of #1768 at 81d8b134: the disk was full when the names were to be written, and the agent was restarted.
    it('one whose helpers could not be written down is over only for who knows them; a later write names them after all', async () => {
      const dir = runDir();
      const ledger = createCliProcessLedger(dir);
      const gone = { ...spawned(1, 'a'), pid: 2 ** 22 + 4242, marker: 'marker-unnamed' };
      const knows = (...noted: Array<[number, string]>) => ({ noted: new Map(noted), looking: () => undefined });
      const sweep = (seen?: (runId: string) => SeenRun | undefined, onCleared?: () => void) => {
        const errors: string[] = [];
        return sweepOrphanClis(dir, {
          graceMs: 100,
          hooks: { findMarked: async () => [] },
          onError: (message) => errors.push(message),
          ...(seen ? { seen } : {}),
          ...(onCleared ? { onCleared } : {}),
        }).then((result) => ({ kept: result.kept, cleared: result.cleared.length, errors }));
      };
      const [record, named] = [`turn-${run(1)}.json`, `turn-${run(1)}.named`];
      ledger.record(gone);
      expect(fs.readdirSync(dir).sort()).toEqual([record, named]);
      const lacksNames = () => fs.rmSync(path.join(dir, named)); // as `addNoted` leaves it when it cannot write
      lacksNames();
      expect(ledger.list()).toHaveLength(1);
      expect(ledger.leftFor('a')).toBe('cli');
      expect(ledger.leftFor('b')).toBeUndefined();

      expect(await sweep()).toEqual({ kept: [run(1)], cleared: 0, errors: [expect.stringContaining(record)] });
      expect(await sweep(() => undefined)).toMatchObject({ kept: [run(1)] });
      fs.mkdirSync(path.join(dir, named)); // something else in its place says nothing
      expect(await sweep()).toMatchObject({ kept: [run(1)] });
      fs.rmdirSync(path.join(dir, named));
      expect(ledger.leftFor('a')).toBe('cli');
      expect(await sweep(() => knows([2 ** 22 + 4243, 'T9']))).toEqual({ kept: [], cleared: 1, errors: [] });
      expect(fs.readdirSync(dir)).toEqual([]);

      ledger.record(gone);
      lacksNames();
      expect(ledger.addNoted({ ...gone, noted: [[2 ** 22 + 4243, 'T9']] })).toBeUndefined();
      expect(fs.readdirSync(dir).sort()).toEqual([record, named]);
      expect(await sweep()).toMatchObject({ kept: [], cleared: 1 });
      expect(fs.readdirSync(dir)).toEqual([]); // the sweep takes both

      ledger.record(gone);
      ledger.remove(run(1));
      expect(fs.readdirSync(dir)).toEqual([]);

      // An agent before 0.7.1 kept no names, and its record says nothing of them: judged as ever.
      const { named: _not, ...older } = ledger.list()[0] ?? { state: 'spawned', ...gone };
      fs.writeFileSync(path.join(dir, record), JSON.stringify({ ...older }));
      expect(await sweep()).toMatchObject({ kept: [], cleared: 1, errors: [] });
    });

    it('… the record is there only with what says that it is whole, and goes before it', () => {
      const dir = runDir();
      const ledger = createCliProcessLedger(dir);
      const named = path.join(dir, `turn-${run(1)}.named`);
      fs.mkdirSync(named); // in its way: it can be neither written nor removed as a file
      expect(() => ledger.record(spawned(1, 'a'))).toThrow();
      expect(fs.existsSync(fileOf(dir, 1))).toBe(false); // no CLI runs on it
      fs.writeFileSync(fileOf(dir, 1), 'the record before');
      expect(() => ledger.addNoted({ ...spawned(1, 'a'), noted: [] })).toThrow();
      expect(fs.readFileSync(fileOf(dir, 1), 'utf8')).toBe('the record before'); // nothing behind a mark that stays
      ledger.remove(run(1));
      expect(fs.readdirSync(dir)).toEqual([path.basename(named)]);
      fs.rmdirSync(named);
    });

    it('a turn known to be over here blocks no other, though its record had to stay', () => {
      const ledger = createCliProcessLedger(runDir());
      ledger.record(spawned(1, 'a'));
      expect(ledger.leftFor('a', 60_000)).toBe('cli');
      ledger.isOver(run(1));
      expect(ledger.leftFor('a', 60_000)).toBeUndefined();
      ledger.remove(run(1));
      ledger.record(spawned(1, 'a'));
      expect(ledger.leftFor('a')).toBe('cli');
    });

    it.each([
      ['cannot be parsed', '{"state":"spaw', /JSON/],
      ['is no record', '{}', /not a turn record/],
      [
        'names what its CLI started in no shape it could be looked for',
        JSON.stringify({ state: 'spawned', ...spawned(1, 'b'), noted: [{ pid: 7, started: 'T1' }] }),
        /not a turn record/,
      ],
      ['cannot be read', undefined, /EISDIR/],
    ])('a record that %s counts for every session, by its name, until it is gone', (_what, content, reason) => {
      const dir = runDir();
      const ledger = createCliProcessLedger(dir);
      const file = fileOf(dir, 1);
      if (content === undefined) fs.mkdirSync(file);
      else fs.writeFileSync(file, content);
      expect(ledger.leftFor('a')).toEqual({ unreadable: file, reason: expect.stringMatching(reason) });
      // Also beside the session's own record, and when that one is gone.
      ledger.record(spawned(2, 'a'));
      expect(ledger.leftFor('a')).toMatchObject({ unreadable: file });
      ledger.remove(run(2));
      expect(ledger.leftFor('a')).toMatchObject({ unreadable: file });
      fs.rmSync(file, { recursive: true });
      expect(ledger.leftFor('a')).toBeUndefined();
    });

    it('no folder: nothing. One that cannot be looked into counts for every session', () => {
      const dir = runDir();
      expect(createCliProcessLedger(path.join(dir, 'none')).leftFor('a')).toBeUndefined();
      const file = path.join(dir, 'file');
      fs.writeFileSync(file, '');
      const inFile = path.join(file, 'run'); // below a file: `existsSync` says no to it, as to a folder it may not see
      for (const folder of [file, inFile]) {
        expect(createCliProcessLedger(folder).leftFor('a')).toEqual({
          unreadable: folder,
          reason: expect.stringContaining('ENOTDIR'),
        });
      }
    });
  });

  it.each([
    ['an older agent’s record', false],
    ['one with its start time in UTC', true],
  ])('ends at startup a recorded CLI group still running as the same process — the whole group (%s)', async (_what, born) => {
    const dir = runDir();
    const { leader } = detachedTree();
    await waitFor(() => groupMembers(leader).length >= 3, 3_000);
    const members = groupMembers(leader);
    expect(members.length).toBeGreaterThanOrEqual(3);
    createCliProcessLedger(dir).record({
      runId: run(1),
      pid: leader,
      startedAt: processStartTime(leader) as string,
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: Date.now(),
    });

    // Whose session it is cannot be told while its start time cannot be read.
    const errors: string[] = [];
    const unread = { graceMs: 0, hooks: { findMarked: noMarked, startTime: () => undefined } };
    expect(await sweepOrphanClis(dir, { ...unread, onError: (e) => errors.push(e) })).toMatchObject({ kept: [run(1)] });
    expect(errors.join()).toContain('its start time could not be read');
    expect(members.every((pid) => isProcessAlive(pid))).toBe(true);

    // … nor when `ps` fails for every look at that one process: then it does not seem to be there at all.
    const signals: unknown[] = [];
    const nowhere = 2 ** 22 + 77;
    const elsewhere = runDir();
    const { born: _utc, ...older } = createCliProcessLedger(dir).list()[0] as CliProcessRecord;
    createCliProcessLedger(elsewhere).record({ ...older, pid: nowhere });
    expect(
      await sweepOrphanClis(elsewhere, {
        graceMs: 0,
        hooks: {
          table: async () => [row(nowhere, 'T1')],
          listSession: async () => [nowhere],
          findMarked: noMarked,
          startTime: () => undefined,
          signal: (...sent) => signals.push(sent),
          signalGroup: (...sent) => signals.push(sent),
        },
      }),
    ).toMatchObject({ kept: [run(1)] });
    expect(signals).toEqual([]);

    // This machine has gone to another time zone: the record has it in UTC, too.
    if (born)
      for (const one of createCliProcessLedger(dir).list()) {
        if (one.state === 'spawned')
          createCliProcessLedger(dir).record({ ...one, startedAt: 'elsewhere', born: listedStart(leader) });
      }
    const result = await sweepOrphanClis(dir, { graceMs: 500, hooks: { findMarked: noMarked } });
    expect(result.ended).toEqual([run(1)]);
    expect(await waitFor(() => members.every((pid) => !isProcessAlive(pid)), 3_000)).toBe(true);
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it.each([
    ['of an older agent', {}],
    ['', { born: 'Thu Jan 1 00:00:00 1970' }],
  ])('leaves alone a recorded pid now held by another process (pid reuse), and forgets the record%s', async (_whose, born) => {
    const dir = runDir();
    const { leader } = detachedTree();
    createCliProcessLedger(dir).record({
      runId: run(2),
      pid: leader,
      // Not this process's start time: the CLI recorded here ended long ago and the OS reused its pid.
      startedAt: 'Thu Jan  1 09:00:00 1970',
      ...born,
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: Date.now(),
    });
    const result = await sweepOrphanClis(dir, { graceMs: 200, hooks: { findMarked: noMarked } });
    expect(result.ended).toEqual([]);
    expect(result.reused).toEqual([run(2)]);
    await new Promise((r) => setTimeout(r, 300));
    expect(isProcessAlive(leader)).toBe(true);
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it('ends what a dead leader left in its session — a child in a process group of its own included', async () => {
    const dir = runDir();
    // A session leader that starts a child in a group of its own (same session), reports it, and exits.
    const leader = spawn(
      process.execPath,
      [
        '-e',
        `const c = require('node:child_process').spawn('perl', ['-e', 'setpgrp(0, 0); exec "sleep", "84"'], { stdio: 'ignore' });
         process.stdout.write(String(c.pid)); setTimeout(() => process.exit(0), 300);`,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    children.push(leader);
    const leaderPid = leader.pid as number;
    const startedAt = processStartTime(leaderPid) as string;
    let out = '';
    leader.stdout?.on('data', (chunk) => {
      out += chunk;
    });
    await waitFor(() => !isProcessAlive(leaderPid) && out !== '', 5_000);
    const child = Number(out);
    expect(isProcessAlive(child)).toBe(true);
    createCliProcessLedger(dir).record({
      runId: run(3),
      pid: leaderPid,
      startedAt,
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: Date.now(),
    });

    const result = await sweepOrphanClis(dir, { graceMs: 300, hooks: { findMarked: noMarked } });
    expect(await waitFor(() => !isProcessAlive(child), 5_000)).toBe(true);
    expect(result.cleared.map((r) => r.runId)).toEqual([run(3)]);
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it('reads the turn’s processes again before each signal — a pid that is another program after its SIGTERM is not SIGKILLed', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({
      runId: run(4244),
      pid: 4244,
      startedAt: 'T0',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: T0_MS,
    });
    const signals: Array<[number, string]> = [];
    let termed = false;
    let killed = false;
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      hooks: {
        // The rule checks each target's pid and start time in the process list before every signal. After the SIGTERM,
        // 4244 has ended and the OS gave its pid to another program (another start time, outside the session); 4245
        // ignores the SIGTERM and ends at SIGKILL.
        table: async () => [row(4244, termed ? 'T5' : 'T0'), ...(killed ? [] : [row(4245, 'T9')])],
        startTime: () => 'T0',
        listSession: async () => (killed ? [] : termed ? [4245] : [4244, 4245]),
        findMarked: async () => [],
        signal: (pid, signal) => {
          signals.push([pid, signal]);
          if (signal === 'SIGTERM') termed = true;
          if (signal === 'SIGKILL' && pid === 4245) killed = true;
        },
        signalGroup: () => undefined,
        sleep: shortSleep,
      },
    });
    expect(signals.filter(([, s]) => s === 'SIGTERM').map(([p]) => p)).toEqual([4244, 4245]);
    expect(signals.filter(([, s]) => s === 'SIGKILL').map(([p]) => p)).toEqual([4245]);
    // Nothing of the turn is left: confirmed, the record goes.
    expect(result.ended).toEqual([run(4244)]);
    expect(result.kept).toEqual([]);
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it('finds by the turn marker what left the CLI’s session, and keeps the record while it outlives SIGKILL — signalled again each round until the cleanup deadline', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({
      runId: run(4248),
      pid: 4248,
      startedAt: 'T0',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-escaped',
      turnStartedAt: T0_MS,
    });
    const asked: string[] = [];
    const signals: Array<[number, string]> = [];
    const errors: string[] = [];
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      cleanupDeadlineMs: 600,
      onError: (message) => errors.push(message),
      hooks: {
        // The escaped process is in the process list (where the rule checks its identity before each signal), in no
        // session of the CLI's, found by its marker — and no signal ends it.
        table: async () => [row(5001, 'T7')],
        listSession: async () => [],
        findMarked: async (name, value, since) => {
          asked.push(`${name}=${value} since ${since}`);
          return [5001];
        },
        signal: (pid, signal) => signals.push([pid, signal]),
        signalGroup: () => undefined,
        sleep: shortSleep,
      },
    });
    expect(asked[0]).toBe(`SOMA_NODE_TURN=m-escaped since ${T0_MS}`);
    expect(signals[0]).toEqual([5001, 'SIGTERM']);
    // After its grace, SIGKILL — again each round while it is still there, and to nothing else.
    expect(signals.length).toBeGreaterThan(1);
    expect(new Set(signals.slice(1).map(([p, s]) => `${p} ${s}`))).toEqual(new Set(['5001 SIGKILL']));
    expect(errors.join('\n')).toMatch(/still there at the cleanup deadline/);
    expect(result.kept).toEqual([run(4248)]);
    expect(
      createCliProcessLedger(dir)
        .list()
        .map((r) => r.runId),
    ).toEqual([run(4248)]);
  });

  it('keeps the record when the processes cannot be listed — and does not throw', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({
      runId: run(4246),
      pid: 4246,
      startedAt: 'T0',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: T0_MS,
    });
    const fail = async (): Promise<never> => {
      throw new ProcessListError('injected');
    };
    const result = await sweepOrphanClis(dir, { graceMs: 50, hooks: { table: fail, listSession: fail } });
    expect(result.kept).toEqual([run(4246)]);
    expect(
      createCliProcessLedger(dir)
        .list()
        .map((r) => r.runId),
    ).toEqual([run(4246)]);
  });

  it('a process list that fails at first is never read as pid reuse: a marker-less child left in the CLI’s session keeps the record, and a later sweep ends it', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({
      runId: run(4250),
      pid: 4250,
      startedAt: 'T0',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: T0_MS,
    });
    // The CLI (4250) is gone; its child 4251 stays in its session and holds no marker.
    let childAlive = true;
    let failFirst = true;
    const row = (pid: number, started: string) => ({ pid, ppid: 1, state: 'S', started, command: 'x' });
    const signals: Array<[number, string]> = [];
    const cleared: string[] = [];
    const hooks = {
      table: async () => {
        if (failFirst) {
          failFirst = false;
          throw new ProcessListError('injected: the first process list fails');
        }
        return childAlive ? [row(4251, 'T1')] : [];
      },
      listSession: async (sid: number) => (sid === 4250 && childAlive ? [4251] : []),
      findMarked: async () => [],
      signal: (pid: number, signal: NodeJS.Signals) => {
        signals.push([pid, signal]);
        if (signal === 'SIGKILL') childAlive = false;
      },
      signalGroup: () => undefined,
    };
    const first = await sweepOrphanClis(dir, {
      graceMs: 50,
      hooks,
      onCleared: (record) => cleared.push(record.runId),
    });
    expect(first.kept).toEqual([run(4250)]);
    expect(first.reused).toEqual([]);
    expect(cleared).toEqual([]);
    expect(
      createCliProcessLedger(dir)
        .list()
        .map((r) => r.runId),
    ).toEqual([run(4250)]);
    // The next sweep reads the list: the session is the CLI's, and the child in it is ended before it is confirmed.
    const second = await sweepOrphanClis(dir, {
      graceMs: 50,
      hooks,
      onCleared: (record) => cleared.push(record.runId),
    });
    expect(second.ended).toEqual([run(4250)]);
    expect(signals.filter(([p]) => p === 4251).map(([, s]) => s)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(cleared).toEqual([run(4250)]);
  });

  it('a helper the executor had noted — a session of its own, no marker — is ended before the turn counts as gone; without that note nobody would see it', async () => {
    const swept = async (noted?: Array<[number, string]>) => {
      const dir = runDir();
      const helper = spawn('/bin/sleep', ['74'], { detached: true, stdio: 'ignore', env: {} });
      children.push(helper);
      const pid = helper.pid as number;
      const note = noted ?? [[pid, listedStart(pid)] as [number, string]];
      createCliProcessLedger(dir).record({
        runId: run(4260),
        pid: 2 ** 22 + 4260,
        startedAt: 'T0',
        sessionKey: 's',
        turnId: 't',
        channelId: 'c',
        marker: 'm-c',
        turnStartedAt: T0_MS,
        ...(note.length > 0 ? { noted: note.map(([p, at]) => [p || pid, at] as const) } : {}),
      });
      // An agent that runs in another time zone now.
      vi.stubEnv('TZ', 'Pacific/Auckland');
      const result = await sweepOrphanClis(dir, { graceMs: 2_000, hooks: { findMarked: noMarked } }).finally(() =>
        vi.unstubAllEnvs(),
      );
      expect(createCliProcessLedger(dir).list()).toEqual([]);
      return { result, alive: isProcessAlive(pid) };
    };
    expect(await swept()).toMatchObject({ result: { ended: [run(4260)] }, alive: false });
    // The pid is another program's by now (another start time): left alone. And a record with nothing noted.
    expect(await swept([[0, 'Mon Nov 30 10:00:00 2026']])).toMatchObject({ result: { ended: [] }, alive: true });
    expect(await swept([])).toMatchObject({ result: { ended: [] }, alive: true });
  });

  it('… also when only this process knows of it, and one record that cannot be removed does not stop the sweep', async () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    const helper = spawn('/bin/sleep', ['75'], { detached: true, stdio: 'ignore', env: {} });
    children.push(helper);
    const pid = helper.pid as number;
    for (const n of [4270, 4271]) {
      ledger.record({
        runId: run(n),
        pid: 2 ** 22 + n,
        startedAt: 'T0',
        sessionKey: `s-${n}`,
        turnId: 't',
        channelId: 'c',
        marker: `m-${n}`,
        turnStartedAt: T0_MS,
      });
    }
    const errors: string[] = [];
    const result = await sweepOrphanClis(dir, {
      graceMs: 2_000,
      hooks: { findMarked: noMarked },
      seen: (runId) =>
        runId === run(4271) ? { noted: new Map([[pid, listedStart(pid)]]), looking: () => undefined } : undefined,
      onError: (message) => errors.push(message),
      onCleared: ({ runId }) => {
        if (runId !== run(4270)) return;
        const file = path.join(dir, `turn-${runId}.json`);
        fs.rmSync(file);
        fs.mkdirSync(file); // what stands there now is not removed as a file
      },
    });
    expect(result).toMatchObject({ kept: [run(4270)], ended: [run(4271)] });
    expect(errors).toEqual([expect.stringContaining('turn-')]);
    expect(isProcessAlive(pid)).toBe(false);
  });

  // Bot review of #1768 at 5576013b: the node is removed while the executor still waits for a list it asked for before
  // its CLI exited. What that one names, nothing else finds.
  describe('a helper its executor sees only while the sweep runs', () => {
    const CLI = { pid: 2 ** 22 + 76, started: 'T0' };
    const HELPER = { pid: 2 ** 22 + 77, started: 'T7' };
    const NONE: SeenRun = { noted: new Map(), looking: () => undefined };
    let dir: string;
    let running: Map<number, { started: string; leads?: boolean }>;
    let signalled: number[];
    beforeEach(() => {
      dir = runDir();
      createCliProcessLedger(dir).record({
        runId: run(4280),
        pid: CLI.pid,
        startedAt: CLI.started,
        sessionKey: 's',
        turnId: 't',
        channelId: 'c',
        marker: 'm',
        turnStartedAt: T0_MS,
      });
      running = new Map([[HELPER.pid, { started: HELPER.started }]]);
      signalled = [];
    });
    /** A machine with what is in `running`; a signal ends it. */
    const sweep = (
      seen: SeenRun,
      more: Partial<Parameters<typeof sweepOrphanClis>[1]> = {},
      hooks: ProcessHooks = {},
    ) =>
      sweepOrphanClis(dir, {
        graceMs: 0,
        seen: () => seen,
        hooks: {
          table: async () =>
            [...running].map(([pid, { started }]) => ({
              pid,
              ppid: 1,
              pgid: pid,
              state: 'S',
              started,
              command: 'x',
            })) as never,
          startTime: (pid) => running.get(pid)?.started,
          listSession: async (sid) => (running.get(sid)?.leads ? [sid] : []),
          findMarked: noMarked,
          signal: (pid) => {
            signalled.push(pid);
            running.delete(pid);
          },
          sleep: async () => undefined,
          ...hooks,
        },
        ...more,
      });
    /** A look under way, and what it says in the end. */
    function heldLook() {
      const noted = new Map<number, string>();
      let end: () => void = () => undefined;
      let looking: Promise<void> | undefined = new Promise<void>((resolve) => {
        end = () => {
          noted.set(HELPER.pid, HELPER.started);
          looking = undefined;
          resolve();
        };
      });
      return { seen: { noted, looking: () => looking } satisfies SeenRun, end: () => end() };
    }

    it('the CLI is ended at once, the turn is over only after that look, and what it saw is ended too', async () => {
      running.set(CLI.pid, { started: CLI.started, leads: true });
      const look = heldLook();
      let over = false;
      const swept = sweep(look.seen).finally(() => (over = true));
      await new Promise((r) => setTimeout(r, 100));
      expect([over, signalled]).toEqual([false, [CLI.pid]]);
      look.end();
      expect(await swept).toMatchObject({ ended: [run(4280)], kept: [] });
      expect(signalled).toEqual([CLI.pid, HELPER.pid]);
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    it('… and a program that got the CLI’s pid meanwhile is left alone', async () => {
      running.set(CLI.pid, { started: CLI.started, leads: true });
      const look = heldLook();
      const swept = sweep(look.seen, {}, { startTime: (pid) => running.get(pid)?.started });
      await new Promise((r) => setTimeout(r, 100));
      running.set(CLI.pid, { started: 'T9', leads: true });
      look.end();
      expect(await swept).toMatchObject({ ended: [run(4280)], kept: [] });
      expect(signalled).toEqual([CLI.pid, HELPER.pid]);
      expect(running.has(CLI.pid)).toBe(true);
    });

    // Bot review of #1768 at d5034312: the revoked agent left with the first answer.
    it.each([
      ['and then it can', 1, { ended: [run(4280)], kept: [] }],
      ['nor then: once more, and no further', Number.POSITIVE_INFINITY, { ended: [], kept: [run(4280)] }],
    ])('… also where the first pass could not tell, %s', async (_then, failures, result) => {
      const look = heldLook();
      let scans = 0;
      const findMarked = async () => {
        scans += 1;
        if (scans <= failures) throw new Error('the scan failed');
        return [];
      };
      const swept = sweep(look.seen, {}, { findMarked });
      await new Promise((r) => setTimeout(r, 50));
      expect(signalled).toEqual([]);
      look.end();
      expect(await swept).toMatchObject(result);
      expect(signalled).toContain(HELPER.pid);
    });

    it('… and where a look is always under way, as of a CLI that lives on, it ends all the same', async () => {
      let looks = 0;
      // As long as it is asked, and for the test's sake not for ever.
      const looking = () => (++looks < 50 ? new Promise<void>((resolve) => setImmediate(resolve)) : undefined);
      const findMarked = () => Promise.reject(new Error('the scan failed'));
      expect(await sweep({ noted: new Map(), looking }, {}, { findMarked })).toMatchObject({ kept: [run(4280)] });
      expect(looks).toBe(3);
    });

    it('… also one that starts something new all the time: that turn is not said to be over', async () => {
      const noted = new Map<number, string>();
      let looks = 0;
      const looking = () => Promise.resolve().then(() => void noted.set(++looks + 5_000, 'T7'));
      expect(await sweep({ noted, looking })).toMatchObject({ kept: [run(4280)] });
      expect(looks).toBe(3);
    });

    // Bot review of #1768 at fec7b536 (P1): that look began while the CLI ran, and the pass that ended the CLI was the last.
    it('… and what the last look names is ended, too, though no pass could tell', async () => {
      running.set(CLI.pid, { started: CLI.started, leads: true });
      const noted = new Map<number, string>();
      let asked = 0;
      const looking = () => {
        asked += 1;
        if (asked === 1) return Promise.resolve();
        return asked === 2 ? Promise.resolve().then(() => void noted.set(HELPER.pid, HELPER.started)) : undefined;
      };
      const findMarked = () => Promise.reject(new Error('the scan failed'));
      expect(await sweep({ noted, looking }, {}, { findMarked })).toMatchObject({ kept: [run(4280)] });
      expect([...new Set(signalled)]).toEqual([CLI.pid, HELPER.pid]);
    });

    it('… and where it saw nothing more, what was ended before it still counts', async () => {
      let asked = 0;
      const looking = () => (++asked === 1 ? Promise.resolve() : undefined);
      const gone: string[][] = [];
      const result = await sweep(
        { noted: new Map([[HELPER.pid, HELPER.started]]), looking },
        { onRemoved: (runId) => gone.push([runId, ...fs.readdirSync(dir)]) },
      );
      expect(result).toMatchObject({ ended: [run(4280)], kept: [] });
      expect(gone).toEqual([[run(4280)]]); // told in the step in which its record goes
    });

    it('… or is over by then, but came in after the last scan', async () => {
      let reads = 0;
      class Late extends Map<number, string> {
        override *[Symbol.iterator](): MapIterator<[number, string]> {
          yield* super[Symbol.iterator]();
          reads += 1;
          if (reads === 1 + MIN_CONFIRMATION_SCANS) this.set(HELPER.pid, HELPER.started); // after the last one
        }
      }
      expect(await sweep({ ...NONE, noted: new Late() })).toMatchObject({ ended: [run(4280)], kept: [] });
      expect(signalled).toEqual([HELPER.pid]);
    });
  });

  // Bot review of #1768 at 5576013b: read as an empty folder, it armed no further sweep.
  it('a folder that is there and cannot be read is no empty one', async () => {
    const dir = runDir();
    expect(await sweepOrphanClis(path.join(dir, 'none'), { graceMs: 0 })).toMatchObject({ kept: [], cleared: [] });
    const inside = path.join(dir, 'home', 'run');
    fs.mkdirSync(inside, { recursive: true });
    fs.chmodSync(path.dirname(inside), 0o000);
    try {
      await expect(sweepOrphanClis(inside, { graceMs: 0 })).rejects.toThrow(/EACCES/);
    } finally {
      fs.chmodSync(path.dirname(inside), 0o700);
    }
  });

  it('leaves out the records it is told to (the turns still running)', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({
      runId: run(4247),
      pid: 4247,
      startedAt: 'T0',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: T0_MS,
    });
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      exclude: new Set([run(4247)]),
      hooks: { table: async () => [], listSession: async () => [] },
    });
    expect(result).toEqual({ ended: [], reused: [], kept: [], cleared: [] });
    expect(
      createCliProcessLedger(dir)
        .list()
        .map((r) => r.runId),
    ).toEqual([run(4247)]);
  });

  it('a turn still preparing never ran a CLI: the sweep reports it cleared and removes it, reading no process', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).prepare({ runId: run(6), sessionKey: 's-prep', turnId: 't-prep', channelId: 'c-prep' });
    const looked: string[] = [];
    const cleared: string[] = [];
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      hooks: {
        table: async () => {
          looked.push('table');
          return [];
        },
        listSession: async () => {
          looked.push('session');
          return [];
        },
        findMarked: async () => {
          looked.push('marker');
          return [];
        },
      },
      onCleared: (record) => cleared.push(`${record.state} ${record.sessionKey} ${record.turnId}`),
    });
    expect(looked).toEqual([]);
    expect(cleared).toEqual(['preparing s-prep t-prep']);
    expect(result).toMatchObject({ ended: [], reused: [], kept: [] });
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it('keeps a preparing record whose result could not be kept', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).prepare({ runId: run(7), sessionKey: 's', turnId: 't', channelId: 'c' });
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      onCleared: () => {
        throw new Error('cannot keep it');
      },
    });
    expect(result.kept).toEqual([run(7)]);
    expect(createCliProcessLedger(dir).list()).toMatchObject([{ state: 'preparing', runId: run(7) }]);
  });

  it('a record that names another run than its own file is not one: not listed, never acted on — kept, unconfirmed', async () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    ledger.prepare({ runId: run(8), sessionKey: 's', turnId: 't', channelId: 'c' });
    // Copied under another run's name (the launch gate reads a record by its file name).
    fs.copyFileSync(path.join(dir, `turn-${run(8)}.json`), path.join(dir, `turn-${run(9)}.json`));
    expect(ledger.list().map((r) => r.runId)).toEqual([run(8)]);
    const cleared: string[] = [];
    const result = await sweepOrphanClis(dir, { graceMs: 50, onCleared: (record) => cleared.push(record.runId) });
    expect(cleared).toEqual([run(8)]);
    expect(result.kept).toEqual([run(9)]);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('turn-'))).toEqual([`turn-${run(9)}.json`]);
  });

  it('forgets a record whose process is gone; one that cannot be parsed or read is kept and counted unconfirmed, byte for byte', async () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    ledger.record({
      runId: run(5),
      pid: 2 ** 22 + 777,
      startedAt: 'x',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
      marker: 'm-c',
      turnStartedAt: Date.now(),
    });
    fs.writeFileSync(path.join(dir, `turn-${run(99)}.json`), '{ nope');
    // Unreadable: no permission to read it.
    fs.writeFileSync(path.join(dir, `turn-${run(98)}.json`), '{"locked":"away"}');
    fs.chmodSync(path.join(dir, `turn-${run(98)}.json`), 0o000);
    const errors: string[] = [];
    try {
      const result = await sweepOrphanClis(dir, {
        graceMs: 100,
        hooks: { findMarked: noMarked },
        onError: (message) => errors.push(message),
      });
      expect(result.ended).toEqual([]);
      expect(result.cleared.map((r) => r.runId)).toEqual([run(5)]);
      expect(result.kept.sort()).toEqual([run(98), run(99)]);
      expect(
        fs
          .readdirSync(dir)
          .filter((name) => name.startsWith('turn-'))
          .sort(),
      ).toEqual([`turn-${run(98)}.json`, `turn-${run(99)}.json`]);
      expect(errors.join('\n')).toMatch(new RegExp(`turn-${run(99)}\\.json`));
    } finally {
      if (fs.existsSync(path.join(dir, `turn-${run(98)}.json`)))
        fs.chmodSync(path.join(dir, `turn-${run(98)}.json`), 0o600);
    }
    expect(fs.readFileSync(path.join(dir, `turn-${run(99)}.json`), 'utf8')).toBe('{ nope');
    expect(fs.readFileSync(path.join(dir, `turn-${run(98)}.json`), 'utf8')).toBe('{"locked":"away"}');
  });
});

describe('the one-agent lock', () => {
  const STALE = { pid: 2 ** 22 + 11, startedAt: 'Thu Jan  1 09:00:00 1970' };
  const A = { pid: 2 ** 22 + 21, startedAt: 'Mon Nov 30 10:00:01 2026' };
  const B = { pid: 2 ** 22 + 22, startedAt: 'Mon Nov 30 10:00:02 2026' };
  const C = { pid: 2 ** 22 + 23, startedAt: 'Mon Nov 30 10:00:03 2026' };
  /** Which owners run: the contenders do, the stale owner does not. */
  const ownerState = (owner: { pid: number; startedAt: string }) =>
    owner.pid === STALE.pid ? ('dead' as const) : ('alive' as const);
  const lockOwner = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'agent.lock'), 'utf8')).pid as number;
  const attempt = (dir: string, self: typeof A, onStep?: (step: string) => void) => {
    try {
      return acquireAgentLock(dir, { self, ownerState, onStep });
    } catch (error) {
      expect(error).toBeInstanceOf(AgentLockError);
      return undefined;
    }
  };

  function staleLock(): string {
    const dir = runDir();
    fs.writeFileSync(path.join(dir, 'agent.lock'), JSON.stringify({ ...STALE, token: 'stale' }));
    return dir;
  }

  it('takes no lock in a run folder that is a link — nothing is written where it points', () => {
    const dir = runDir();
    const outside = runDir();
    const run = path.join(dir, 'run');
    fs.symlinkSync(outside, run);
    expect(() => acquireAgentLock(run, { self: A, ownerState })).toThrow(AgentLockError);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('a stale lock and three contenders, B judging it stale just before A takes it over and C trying while B acts: exactly one holds', () => {
    const dir = staleLock();
    const held: Array<{ who: string; lock: ReturnType<typeof acquireAgentLock> | undefined }> = [];
    let first = true;
    const b = attempt(dir, B, (step) => {
      if (!first) return;
      first = false;
      // B has judged the stale lock dead. A, quicker, takes it over now …
      held.push({ who: 'A', lock: attempt(dir, A) });
      // … and C comes while B is still acting on what it saw.
      held.push({ who: 'C', lock: attempt(dir, C) });
      expect(step).toBeTruthy();
    });
    held.push({ who: 'B', lock: b });
    const holders = held.filter((entry) => entry.lock?.held());
    expect(holders.map((entry) => entry.who)).toEqual(['A']);
    expect(lockOwner(dir)).toBe(A.pid);
  });

  it('every interleaving of three contenders at every takeover step leaves exactly one holder', () => {
    for (const interleaveAt of ['judged', 'claimed']) {
      for (const order of [
        [A, B, C],
        [B, C, A],
        [C, A, B],
      ]) {
        const dir = staleLock();
        const [first, second, third] = order;
        const locks: Array<ReturnType<typeof acquireAgentLock> | undefined> = [];
        let fired = false;
        locks.push(
          attempt(dir, first, (step) => {
            if (step !== interleaveAt || fired) return;
            fired = true;
            locks.push(attempt(dir, second));
            locks.push(attempt(dir, third));
          }),
        );
        expect(locks.filter((lock) => lock?.held()).length, `${interleaveAt} ${order.map((o) => o.pid)}`).toBe(1);
      }
    }
  });

  it('refuses to take over a lock whose owner it cannot identify', () => {
    const dir = runDir();
    // No start time: whether that pid is still the owner cannot be told.
    fs.writeFileSync(path.join(dir, 'agent.lock'), JSON.stringify({ pid: STALE.pid }));
    expect(() => acquireAgentLock(dir, { self: A, ownerState })).toThrow(AgentLockError);
    // An owner whose state cannot be read (ps failed): not taken over either.
    fs.writeFileSync(path.join(dir, 'agent.lock'), JSON.stringify({ ...STALE, token: 't' }));
    expect(() => acquireAgentLock(dir, { self: A, ownerState: () => 'unknown' })).toThrow(AgentLockError);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'agent.lock'), 'utf8'))).toEqual({ ...STALE, token: 't' });
  });

  it('tells a running owner from a dead one by pid and start time — a reused pid is a dead owner', () => {
    const started = processStartTime(process.pid) as string;
    expect(lockOwnerState({ pid: process.pid, startedAt: started })).toBe('alive');
    expect(lockOwnerState({ pid: process.pid, startedAt: 'Thu Jan  1 09:00:00 1970' })).toBe('dead');
    expect(lockOwnerState({ pid: 2 ** 22 + 13, startedAt: started })).toBe('dead');
  });

  it('refuses to take the lock when its own start time is unknown (no one could check it later)', () => {
    const dir = runDir();
    expect(() => acquireAgentLock(dir, { self: { pid: A.pid, startedAt: '' }, ownerState })).toThrow();
    expect(fs.existsSync(path.join(dir, 'agent.lock'))).toBe(false);
  });

  it('finishes a takeover whose taker died half-way (its claim left behind)', () => {
    const dir = staleLock();
    // A dead contender D claimed the stale lock's succession and died before it finished.
    const D = { pid: 2 ** 22 + 31, startedAt: 'Mon Nov 30 09:59:59 2026' };
    const left = new Map<string, Buffer>();
    try {
      acquireAgentLock(dir, {
        self: D,
        ownerState,
        onStep: (step) => {
          if (step !== 'claimed') return;
          // What is on disk at the moment D dies (a kill -9 runs no cleanup) …
          for (const name of fs.readdirSync(dir)) left.set(name, fs.readFileSync(path.join(dir, name)));
          throw new Error('D dies here');
        },
      });
    } catch {
      // … is put back as it was.
    }
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
    for (const [name, bytes] of left) fs.writeFileSync(path.join(dir, name), bytes);
    expect([...left.keys()].some((name) => name.startsWith('agent.lock.succ-'))).toBe(true);
    const deadToo = (owner: { pid: number; startedAt: string }) =>
      owner.pid === STALE.pid || owner.pid === D.pid ? ('dead' as const) : ('alive' as const);
    const a = acquireAgentLock(dir, { self: A, ownerState: deadToo });
    expect(a.held()).toBe(true);
    expect(lockOwner(dir)).toBe(A.pid);
    expect(() => acquireAgentLock(dir, { self: B, ownerState: deadToo })).toThrow(AgentLockError);
    a.release();
    expect(fs.existsSync(path.join(dir, 'agent.lock'))).toBe(false);
  });
});
