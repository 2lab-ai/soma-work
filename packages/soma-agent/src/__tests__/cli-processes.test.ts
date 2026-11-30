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
import { isProcessAlive } from '@soma/remote-node/process-tree';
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
    ledger.record({ pid: 4242, startedAt: 'Mon Nov 30 10:00:00 2026', turnId: 't1', channelId: 'c1' });
    expect(ledger.list()).toEqual([
      { pid: 4242, startedAt: 'Mon Nov 30 10:00:00 2026', turnId: 't1', channelId: 'c1' },
    ]);
    const file = fs.readdirSync(dir).find((name) => name.includes('4242')) as string;
    expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    ledger.remove(4242);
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

  it('forgets a record whose process is gone, and an unreadable record', async () => {
    const dir = runDir();
    const ledger = createCliProcessLedger(dir);
    ledger.record({ pid: 2 ** 22 + 777, startedAt: 'x', turnId: 't', channelId: 'c' });
    fs.writeFileSync(path.join(dir, 'cli-99.json'), '{ nope');
    const result = await sweepOrphanClis(dir, { graceMs: 100 });
    expect(result.ended).toEqual([]);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith('cli-'))).toEqual([]);
  });
});
