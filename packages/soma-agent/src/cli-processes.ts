/**
 * The CLI processes this agent started, on disk (#1528 — the item RN-1 left open): the executor of `@soma/remote-node`
 * starts each CLI detached, in a process group of its own, and ends that tree when its channel goes; but if the agent
 * itself dies (a crash, `kill -9`), nothing is left to end them. So every CLI is recorded in `run/cli-<pid>.json` with
 * the process's start time, removed when it exits, and at the next start the agent ends every recorded group whose pid
 * still runs **with that start time** — a pid the OS has since given to another process is left alone.
 *
 * The same folder holds the one-agent lock (`agent.lock`): two agents on one agent home would sweep each other's CLIs.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { descendantPids, isProcessAlive, processTable, signalGroup, signalPids } from '@soma/remote-node/process-tree';
import { makeDir, readJsonFile, writeFileAtomic } from './fs-util';

export interface CliProcessRecord {
  readonly pid: number;
  /** `ps -o lstart=` of the process when it was recorded: with the pid, it names the process. */
  readonly startedAt: string;
  readonly turnId: string;
  readonly channelId: string;
}

/** The start time of `pid` as `ps` reports it (second resolution), or undefined when no such process runs. */
export function processStartTime(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** Whether `pid` runs and is the process that had `startedAt`. */
export function isSameProcess(pid: number, startedAt: string): boolean {
  return isProcessAlive(pid) && processStartTime(pid) === startedAt;
}

const RECORD = /^cli-(\d+)\.json$/;

function parseRecord(value: unknown): CliProcessRecord | undefined {
  const r = value as Record<string, unknown> | undefined;
  if (
    typeof r !== 'object' ||
    r === null ||
    typeof r.pid !== 'number' ||
    !Number.isSafeInteger(r.pid) ||
    r.pid <= 1 ||
    typeof r.startedAt !== 'string' ||
    typeof r.turnId !== 'string' ||
    typeof r.channelId !== 'string'
  ) {
    return undefined;
  }
  return { pid: r.pid, startedAt: r.startedAt, turnId: r.turnId, channelId: r.channelId };
}

export interface CliProcessLedger {
  record(record: CliProcessRecord): void;
  remove(pid: number): void;
  list(): CliProcessRecord[];
}

export function createCliProcessLedger(runDir: string): CliProcessLedger {
  const file = (pid: number) => path.join(runDir, `cli-${pid}.json`);
  return {
    record(record) {
      makeDir(runDir, 0o700);
      writeFileAtomic(file(record.pid), JSON.stringify(record), 0o600);
    },
    remove(pid) {
      fs.rmSync(file(pid), { force: true });
    },
    list() {
      if (!fs.existsSync(runDir)) return [];
      const out: CliProcessRecord[] = [];
      for (const name of fs.readdirSync(runDir).sort()) {
        if (!RECORD.test(name)) continue;
        try {
          const record = parseRecord(readJsonFile(path.join(runDir, name)));
          if (record) out.push(record);
        } catch {
          // Unreadable: not a record (the sweep removes it).
        }
      }
      return out;
    },
  };
}

export interface SweepResult {
  /** Recorded CLI groups that were still running and were ended. */
  readonly ended: number[];
  /** Recorded pids now held by another process — left alone. */
  readonly reused: number[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * End every recorded CLI that still runs as the recorded process — its whole group and its descendants: SIGTERM,
 * then SIGKILL after `graceMs` for what is left — and forget every record.
 */
export async function sweepOrphanClis(runDir: string, options: { readonly graceMs: number }): Promise<SweepResult> {
  const ended: number[] = [];
  const reused: number[] = [];
  const targets: number[] = [];
  if (!fs.existsSync(runDir)) return { ended, reused };
  for (const name of fs.readdirSync(runDir).sort()) {
    if (!RECORD.test(name)) continue;
    const full = path.join(runDir, name);
    let record: CliProcessRecord | undefined;
    try {
      record = parseRecord(readJsonFile(full));
    } catch {
      record = undefined;
    }
    if (record && isProcessAlive(record.pid)) {
      if (processStartTime(record.pid) === record.startedAt) {
        ended.push(record.pid);
        const table = processTable();
        const tree = [record.pid, ...descendantPids(record.pid, table)];
        targets.push(...tree);
        signalGroup(record.pid, 'SIGTERM');
        signalPids(tree, 'SIGTERM');
      } else {
        reused.push(record.pid);
      }
    }
    fs.rmSync(full, { force: true });
  }
  if (ended.length > 0) {
    const deadline = Date.now() + options.graceMs;
    while (Date.now() < deadline && targets.some((pid) => isProcessAlive(pid))) await sleep(25);
    for (const leader of ended) signalGroup(leader, 'SIGKILL');
    // Only what is still the same program — a pid freed and reused within the grace is not ours any more.
    const survivors = processTable().filter((row) => targets.includes(row.pid));
    signalPids(
      survivors.map((row) => row.pid),
      'SIGKILL',
    );
  }
  return { ended, reused };
}

export class AgentLockError extends Error {
  constructor(readonly holder: number) {
    super(`another soma-agent (pid ${holder}) already runs for this agent home`);
    this.name = 'AgentLockError';
  }
}

/**
 * Take the one-agent lock in `runDir`, or throw {@link AgentLockError} when a live agent holds it (same pid and start
 * time). A lock left by a dead agent is taken over. Returns the release function.
 */
export function acquireAgentLock(runDir: string): () => void {
  makeDir(runDir, 0o700);
  const lock = path.join(runDir, 'agent.lock');
  const me = { pid: process.pid, startedAt: processStartTime(process.pid) ?? '' };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(lock, JSON.stringify(me), { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          const held = readJsonFile(lock) as { pid?: unknown; startedAt?: unknown } | undefined;
          if (held?.pid === me.pid && held.startedAt === me.startedAt) fs.rmSync(lock, { force: true });
        } catch {
          // Unreadable: not ours to remove.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let held: { pid?: unknown; startedAt?: unknown } | undefined;
    try {
      held = readJsonFile(lock) as typeof held;
    } catch {
      held = undefined;
    }
    if (
      typeof held?.pid === 'number' &&
      typeof held.startedAt === 'string' &&
      isSameProcess(held.pid, held.startedAt)
    ) {
      throw new AgentLockError(held.pid);
    }
    fs.rmSync(lock, { force: true });
  }
  throw new AgentLockError(-1);
}
