/**
 * The CLI processes this agent started, on disk (#1528): what lets a later agent end what an earlier one left. The
 * executor of `@soma/remote-node` starts each CLI as the leader of a session of its own (its pid is the session id),
 * and ends that session when its turn ends; if the agent itself dies (a crash, `kill -9`, killed between SIGTERM and
 * SIGKILL), nothing else would.
 *
 * - A record (`run/cli-<pid>.json`: pid, start time, session key, turn id) is written before the CLI's binary runs —
 *   the agent's launch gate holds the exec until it exists — and writing it can fail the spawn: `record` throws, and
 *   a start time it could not read is never recorded.
 * - A record goes only when the CLI's whole session is confirmed gone: the executor's `exit` said `cleared`, or a
 *   sweep listed the session as empty.
 * - The sweep (at startup, at stop, and later for records kept) ends a recorded session by its members — so the
 *   children a dead leader left, even in process groups of their own, are still found: SIGTERM, the grace, then
 *   SIGKILL only to the members that are still the same process (pid and start time read again after the grace).
 *   A recorded pid now held by another process means the session is gone (a pid is not reused while it names a
 *   session): the record goes and nothing is signalled. A process list that fails keeps the record for next time.
 *
 * The same folder holds the one-agent lock (`agent.lock`): two agents on one agent home would sweep each other's CLIs.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isProcessAlive,
  type ProcessRow,
  processTableAsync,
  sessionMembers,
  signalPids,
} from '@soma/remote-node/process-tree';
import { makeDir, readJsonFile, writeFileAtomic } from './fs-util';

export interface CliProcessRecord {
  readonly pid: number;
  /** `ps -o lstart=` of the process when it was recorded: with the pid, it names the process. */
  readonly startedAt: string;
  readonly sessionKey: string;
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
    return out ? out.replace(/\s+/g, ' ') : undefined;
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
    r.startedAt === '' ||
    typeof r.sessionKey !== 'string' ||
    typeof r.turnId !== 'string' ||
    typeof r.channelId !== 'string'
  ) {
    return undefined;
  }
  return { pid: r.pid, startedAt: r.startedAt, sessionKey: r.sessionKey, turnId: r.turnId, channelId: r.channelId };
}

export interface CliProcessLedger {
  /** Write the record (atomically, 0600). Throws when it cannot — the CLI must then not run. */
  record(record: CliProcessRecord): void;
  remove(pid: number): void;
  list(): CliProcessRecord[];
}

export function createCliProcessLedger(runDir: string): CliProcessLedger {
  const file = (pid: number) => path.join(runDir, `cli-${pid}.json`);
  return {
    record(record) {
      if (!record.startedAt) throw new Error(`no start time for pid ${record.pid}: not recorded`);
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

/** How the sweep sees and signals processes; tests replace them. */
export interface ProcessHooks {
  readonly table?: () => Promise<ProcessRow[]>;
  readonly listSession?: (sid: number) => Promise<number[]>;
  readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** How long a session's processes get between SIGKILL and the check that none is left (ms). */
const SESSION_KILL_WAIT_MS = 2_000;
const POLL_MS = 100;

export type SessionSweep = 'ended' | 'cleared' | 'reused' | 'blind';

/**
 * End the whole session a record names. `ended`: it still had members, and none is left now; `cleared`: nothing of it
 * ran any more; `reused`: the recorded pid is another process now, so the session is already gone; `blind`: the
 * processes could not be listed, or a member outlived SIGKILL — not confirmed.
 */
export async function sweepCliSession(
  record: CliProcessRecord,
  options: { readonly graceMs: number; readonly hooks?: ProcessHooks; readonly onError?: (message: string) => void },
): Promise<SessionSweep> {
  const read = options.hooks?.table ?? processTableAsync;
  // A zombie is already gone: only its parent's wait is left.
  const table = async () => (await read()).filter((row) => !row.state?.startsWith('Z'));
  const listSession = options.hooks?.listSession ?? ((sid: number) => sessionMembers(sid));
  const signal = options.hooks?.signal ?? ((pid: number, sig: NodeJS.Signals) => signalPids([pid], sig));
  const sleep = options.hooks?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const sid = record.pid;
  try {
    const rows = await table();
    const leader = rows.find((row) => row.pid === sid);
    if (leader && leader.started !== record.startedAt) return 'reused';
    const identity = (members: readonly number[], from: readonly ProcessRow[]) =>
      members.flatMap((pid) => {
        const row = from.find((r) => r.pid === pid);
        return row ? [{ pid, started: row.started }] : [];
      });
    const targets = identity(await listSession(sid), rows);
    if (targets.length === 0) return 'cleared';
    for (const target of targets) signal(target.pid, 'SIGTERM');
    for (let waited = 0; waited < options.graceMs; waited += POLL_MS) {
      const members = await listSession(sid);
      if (!targets.some((t) => members.includes(t.pid))) break;
      await sleep(POLL_MS);
    }
    // After the grace: SIGKILL only what is still the same process (read again — a pid may have been reused).
    const after = await table();
    const leaderNow = after.find((row) => row.pid === sid);
    const sessionStillOurs = !leaderNow || leaderNow.started === record.startedAt;
    const same = targets.filter((t) => after.some((row) => row.pid === t.pid && row.started === t.started));
    // Members that joined during the grace, when the session id still names our session.
    const joined = sessionStillOurs
      ? identity(await listSession(sid), after).filter((m) => !targets.some((t) => t.pid === m.pid))
      : [];
    const kill = [...same, ...joined];
    for (const target of kill) signal(target.pid, 'SIGKILL');
    for (let waited = 0; waited <= SESSION_KILL_WAIT_MS; waited += POLL_MS) {
      const now = await table();
      if (!kill.some((t) => now.some((row) => row.pid === t.pid && row.started === t.started))) return 'ended';
      await sleep(POLL_MS);
    }
    options.onError?.(`a member of CLI pid ${sid}'s session outlived SIGKILL`);
    return 'blind';
  } catch (error) {
    options.onError?.((error as Error).message);
    return 'blind';
  }
}

export interface SweepResult {
  /** Records whose session still had members, now ended. */
  readonly ended: number[];
  /** Records whose pid another process holds now (left alone). */
  readonly reused: number[];
  /** Records kept: the session could not be confirmed gone. */
  readonly kept: number[];
  /** Every record removed (session confirmed gone) — the turns the main side can be told about. */
  readonly cleared: CliProcessRecord[];
}

/** Sweep every record in `runDir` except `exclude` (the turns still running here). Never throws for a process list. */
export async function sweepOrphanClis(
  runDir: string,
  options: {
    readonly graceMs: number;
    readonly exclude?: ReadonlySet<number>;
    readonly hooks?: ProcessHooks;
    /** Why a session could not be confirmed gone (a process list that failed, a member that outlived SIGKILL). */
    readonly onError?: (message: string) => void;
  },
): Promise<SweepResult> {
  const result: SweepResult = { ended: [], reused: [], kept: [], cleared: [] };
  if (!fs.existsSync(runDir)) return result;
  for (const name of fs.readdirSync(runDir).sort()) {
    const match = name.match(RECORD);
    if (!match) continue;
    if (options.exclude?.has(Number(match[1]))) continue;
    const full = path.join(runDir, name);
    let record: CliProcessRecord | undefined;
    try {
      record = parseRecord(readJsonFile(full));
    } catch {
      record = undefined;
    }
    if (!record) {
      // Not a record anyone can act on (and the agent never writes one without a pid and a start time).
      fs.rmSync(full, { force: true });
      continue;
    }
    const outcome = await sweepCliSession(record, options);
    if (outcome === 'blind') {
      result.kept.push(record.pid);
      continue;
    }
    if (outcome === 'reused') result.reused.push(record.pid);
    if (outcome === 'ended') result.ended.push(record.pid);
    fs.rmSync(full, { force: true });
    result.cleared.push(record);
  }
  return result;
}

export class AgentLockError extends Error {
  constructor(readonly holder: number) {
    super(
      holder > 0
        ? `another soma-agent (pid ${holder}) already runs for this agent home`
        : 'another soma-agent is taking this agent home over right now',
    );
    this.name = 'AgentLockError';
  }
}

interface LockOwner {
  readonly pid: number;
  readonly startedAt: string;
  readonly token: string;
}

function readLock(file: string): { text: string; owner?: LockOwner } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const value = JSON.parse(text) as Partial<LockOwner>;
    if (typeof value.pid === 'number' && typeof value.startedAt === 'string') {
      return { text, owner: { pid: value.pid, startedAt: value.startedAt, token: String(value.token ?? '') } };
    }
  } catch {
    // Unreadable content: treated as a lock nobody holds.
  }
  return { text };
}

export interface AgentLock {
  /** Whether the lock file is still this agent's (checked before anything destructive). */
  held(): boolean;
  release(): void;
}

/**
 * Take the one-agent lock in `runDir`, or throw {@link AgentLockError}. Acquisition is an exclusive create (`wx`) of
 * `agent.lock`. A lock whose owner no longer runs (pid and start time) is taken over by renaming that very file aside
 * to a unique name and creating again — the renamed file is checked to be the one judged stale; when it is not (another
 * agent had just made it), it is put back (`link`, which never overwrites) and this agent refuses. A lock is never
 * unlinked unverified.
 */
export function acquireAgentLock(runDir: string): AgentLock {
  makeDir(runDir, 0o700);
  const lock = path.join(runDir, 'agent.lock');
  const me: LockOwner = {
    pid: process.pid,
    startedAt: processStartTime(process.pid) ?? '',
    token: randomBytes(12).toString('hex'),
  };
  const mine = JSON.stringify(me);
  const take = (): boolean => {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    }
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (take()) {
      return {
        held: () => readLock(lock)?.text === mine,
        release: () => {
          if (readLock(lock)?.text !== mine) return;
          // Moved aside first, so a lock someone else made after this check is never the one removed.
          const aside = `${lock}.released-${randomBytes(6).toString('hex')}`;
          try {
            fs.renameSync(lock, aside);
          } catch {
            return;
          }
          if (fs.readFileSync(aside, 'utf8') === mine) {
            fs.rmSync(aside, { force: true });
            return;
          }
          try {
            fs.linkSync(aside, lock);
            fs.rmSync(aside, { force: true });
          } catch {
            // Another lock is in place: the moved one stays aside (never deleted unverified).
          }
        },
      };
    }
    const seen = readLock(lock);
    if (!seen) continue; // Gone meanwhile: create again.
    if (seen.owner?.startedAt && isSameProcess(seen.owner.pid, seen.owner.startedAt)) {
      throw new AgentLockError(seen.owner.pid);
    }
    // Stale: move exactly that file aside, then create again.
    const aside = `${lock}.stale-${randomBytes(6).toString('hex')}`;
    try {
      fs.renameSync(lock, aside);
    } catch {
      continue; // Someone else moved it first.
    }
    if (fs.readFileSync(aside, 'utf8') !== seen.text) {
      // Not the file judged stale: another agent made it after the check. Put it back and leave it to that agent.
      try {
        fs.linkSync(aside, lock);
        fs.rmSync(aside, { force: true });
      } catch {
        // A third lock is there now: the moved one stays aside (never deleted unverified).
      }
      throw new AgentLockError(-1);
    }
    fs.rmSync(aside, { force: true });
  }
  throw new AgentLockError(-1);
}
