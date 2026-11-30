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
import { afterEach, describe, expect, it } from 'vitest';
import { createCliProcessLedger, processStartTime, sweepOrphanClis } from '../cli-processes';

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
      pid: 4242,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 's1',
      turnId: 't1',
      channelId: 'c1',
    });
    expect(ledger.list()).toEqual([
      { pid: 4242, startedAt: 'Mon Nov 30 10:00:00 2026', sessionKey: 's1', turnId: 't1', channelId: 'c1' },
    ]);
    const file = fs.readdirSync(dir).find((name) => name.includes('4242')) as string;
    expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    ledger.remove(4242);
    expect(ledger.list()).toEqual([]);
  });

  it('throws when it cannot record (the caller must not start the CLI), and never records an unknown start time', () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    expect(() => ledger.record({ pid: 4243, startedAt: '', sessionKey: 's', turnId: 't', channelId: 'c' })).toThrow(
      /start time/,
    );
    fs.chmodSync(dir, 0o500);
    try {
      expect(() =>
        ledger.record({
          pid: 4243,
          startedAt: 'Mon Nov 30 10:00:00 2026',
          sessionKey: 's',
          turnId: 't',
          channelId: 'c',
        }),
      ).toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(ledger.list()).toEqual([]);
  });

  it('ends at startup a recorded CLI group still running as the same process — the whole group', async () => {
    const dir = runDir();
    const { leader } = detachedTree();
    await waitFor(() => groupMembers(leader).length >= 3, 3_000);
    const members = groupMembers(leader);
    expect(members.length).toBeGreaterThanOrEqual(3);
    createCliProcessLedger(dir).record({
      pid: leader,
      startedAt: processStartTime(leader) as string,
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
    });

    const result = await sweepOrphanClis(dir, { graceMs: 500 });
    expect(result.ended).toEqual([leader]);
    expect(await waitFor(() => members.every((pid) => !isProcessAlive(pid)), 3_000)).toBe(true);
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it('leaves alone a recorded pid now held by another process (pid reuse), and forgets the record', async () => {
    const dir = runDir();
    const { leader } = detachedTree();
    createCliProcessLedger(dir).record({
      pid: leader,
      // Not this process's start time: the CLI recorded here ended long ago and the OS reused its pid.
      startedAt: 'Thu Jan  1 09:00:00 1970',
      sessionKey: 's',
      turnId: 't',
      channelId: 'c',
    });
    const result = await sweepOrphanClis(dir, { graceMs: 200 });
    expect(result.ended).toEqual([]);
    expect(result.reused).toEqual([leader]);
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
    createCliProcessLedger(dir).record({ pid: leaderPid, startedAt, sessionKey: 's', turnId: 't', channelId: 'c' });

    const result = await sweepOrphanClis(dir, { graceMs: 300 });
    expect(await waitFor(() => !isProcessAlive(child), 5_000)).toBe(true);
    expect(result.cleared.map((r) => r.pid)).toEqual([leaderPid]);
    expect(createCliProcessLedger(dir).list()).toEqual([]);
  });

  it('after the grace, SIGKILLs only what is still the same process (a pid reused meanwhile is not signalled)', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({ pid: 4244, startedAt: 'T0', sessionKey: 's', turnId: 't', channelId: 'c' });
    const signals: Array<[number, string]> = [];
    let reads = 0;
    const row = (pid: number, started: string) => ({ pid, ppid: 1, state: 'S', started, command: 'x' });
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      hooks: {
        // Before the grace pid 4244 is the recorded CLI; after it, the OS has given 4244 to another process.
        table: async () => (reads++ === 0 ? [row(4244, 'T0'), row(4245, 'T9')] : [row(4244, 'T1'), row(4245, 'T9')]),
        listSession: async () => [4244, 4245],
        signal: (pid, signal) => signals.push([pid, signal]),
        sleep: async () => undefined,
      },
    });
    expect(signals.filter(([, s]) => s === 'SIGTERM').map(([p]) => p)).toEqual([4244, 4245]);
    expect(signals.filter(([, s]) => s === 'SIGKILL').map(([p]) => p)).toEqual([4245]);
    expect(result.kept).toEqual([4244]);
  });

  it('keeps the record when the processes cannot be listed — and does not throw', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({ pid: 4246, startedAt: 'T0', sessionKey: 's', turnId: 't', channelId: 'c' });
    const fail = async (): Promise<never> => {
      throw new ProcessListError('injected');
    };
    const result = await sweepOrphanClis(dir, { graceMs: 50, hooks: { table: fail, listSession: fail } });
    expect(result.kept).toEqual([4246]);
    expect(
      createCliProcessLedger(dir)
        .list()
        .map((r) => r.pid),
    ).toEqual([4246]);
  });

  it('leaves out the records it is told to (the turns still running)', async () => {
    const dir = runDir();
    createCliProcessLedger(dir).record({ pid: 4247, startedAt: 'T0', sessionKey: 's', turnId: 't', channelId: 'c' });
    const result = await sweepOrphanClis(dir, {
      graceMs: 50,
      exclude: new Set([4247]),
      hooks: { table: async () => [], listSession: async () => [] },
    });
    expect(result).toEqual({ ended: [], reused: [], kept: [], cleared: [] });
    expect(
      createCliProcessLedger(dir)
        .list()
        .map((r) => r.pid),
    ).toEqual([4247]);
  });

  it('forgets a record whose process is gone, and an unreadable record', async () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    ledger.record({ pid: 2 ** 22 + 777, startedAt: 'x', sessionKey: 's', turnId: 't', channelId: 'c' });
    fs.writeFileSync(path.join(dir, 'cli-99.json'), '{ nope');
    const result = await sweepOrphanClis(dir, { graceMs: 100 });
    expect(result.ended).toEqual([]);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('cli-'))).toEqual([]);
  });
});
