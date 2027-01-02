/**
 * The turns this agent runs and the CLI processes it started, on disk (#1528): what lets a later agent end what an
 * earlier one left, and report every turn it took. The executor of `@soma/remote-node` starts each CLI as the leader of
 * a session of its own (its pid is the session id), and ends the turn's processes when its turn ends; if the agent
 * itself dies (a crash, `kill -9`, killed between SIGTERM and SIGKILL — or while it was still fetching the CLI),
 * nothing else would.
 *
 * - One record per turn, `run/turn-<runId>.json`, `runId` a random id of that one turn on this node (never a pid: the
 *   OS gives a pid again, and a record kept for an earlier, unconfirmed turn must not be read, opened on or removed as
 *   a later one's). It is written twice, atomically (0600):
 *   1. `preparing` — session key, turn id, channel — before the turn's data connection opens. An agent that dies from
 *      then on (fetching the CLI, say) leaves the next one the turn to report: no CLI of it ever ran.
 *   2. `spawned` — the CLI's pid, its start time, the turn marker and when the turn's CLI started — before the CLI's
 *      binary runs: the agent's launch gate holds the exec until its own run's record names its own pid. Writing it can
 *      fail the spawn: `record` throws, and a start time it could not read is never recorded.
 *   Beside it, from before it is written, stands `turn-<runId>.named`, empty: what the record says of the CLI's helpers
 *   (`noted`) is whole as long as that file is there. To write a helper down the file is taken away first, which needs no
 *   space, and put back behind the new record: an agent that is killed in between, or meets a full disk, leaves a record
 *   no later agent takes the turn for over on.
 * - A record goes once the turn's result is kept (`turn-reports.ts`) and, for a CLI that ran, once the turn's
 *   processes are confirmed gone: the executor's `exit` said `cleared`, or a sweep confirmed it.
 * - The sweep (at startup, at stop, and later for records kept) takes a `preparing` record as a turn whose CLI never
 *   ran, and judges a `spawned` one exactly as the executor judges a turn's end — the one judgment in
 *   `@soma/remote-node/turn-end`: the CLI's session members, every same-user process holding the turn marker
 *   wherever it went (a child that called setsid included), and the descendants the executor had noted (`noted`: the
 *   agent has them of its own turns, and writes them into a record that outlives its turn); SIGTERM, the grace, SIGKILL
 *   to the set read again, and a confirmation that reads the whole set again. A recorded pid now held by another process
 *   means the CLI's session is gone (a pid is not reused while it names a session): the session is not read, the marker
 *   still is. A lookup that fails keeps the record for next time.
 *
 * The same folder holds the one-agent lock (`agent.lock`): two agents on one agent home would sweep each other's CLIs.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isProcessAlive,
  markedProcesses,
  type ProcessRow,
  processTableAsync,
  sessionMembers,
  signalGroup,
  signalPids,
} from '@soma/remote-node/process-tree';
import { endTurnProcesses, type TurnIdentity, type TurnLookups } from '@soma/remote-node/turn-end';
import { makeDir, readJsonFile, writeFileAtomic } from './fs-util';

/** A turn on this node, from before its data connection opens: no CLI of it has run. */
export interface PreparingRecord {
  readonly state: 'preparing';
  /** This one turn on this node (random, see {@link newRunId}) — what names the record, never a pid. */
  readonly runId: string;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly channelId: string;
}

/** A turn whose CLI process exists — recorded before its binary runs. */
export interface CliProcessRecord {
  readonly state: 'spawned';
  readonly runId: string;
  readonly pid: number;
  /** `ps -o lstart=` of the process when it was recorded: with the pid, it names the process. */
  readonly startedAt: string;
  /** The same in UTC, which an agent in another time zone reads alike. Absent: an older agent's. */
  readonly born?: string;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly channelId: string;
  /** The turn marker the executor gave this CLI (`SOMA_NODE_TURN`): what finds its processes wherever they went. */
  readonly marker: string;
  /** When the turn's CLI was started (ms since the epoch): a process older than that is not the turn's. */
  readonly turnStartedAt: number;
  /**
   * The CLI's descendants its executor has noted (pid, start time), those that were there when this was written: about a
   * second after one is seen while the CLI runs, and before its end is cleaned up. A helper with a session of its own and
   * without the marker is found by these alone.
   */
  readonly noted?: ReadonlyArray<readonly [pid: number, started: string]>;
  /** `noted` is whole only while `turn-<runId>.named` is there. Absent: an older agent's, which kept no such names. */
  readonly named?: true;
}

export type TurnRecord = PreparingRecord | CliProcessRecord;

/** A fresh run id: 128 random bits, hex. */
export function newRunId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * The start time of `pid` as `ps` reports it (second resolution), or undefined when no such process runs. In this
 * machine's time zone: the lock and the records of older agents hold it so.
 */
export function processStartTime(pid: number, zone?: 'UTC'): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', ...(zone ? { TZ: zone } : {}) },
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

const RUN_ID = /^[0-9a-f]{32}$/;
const RECORD = /^turn-([0-9a-f]{32})\.json$/;
/** See {@link CliProcessRecord.named}. */
const NAMED = /^turn-([0-9a-f]{32})\.named$/;
const namedFile = (runDir: string, runId: string) => path.join(runDir, `turn-${runId}.named`);
/** That file, not something else in its place. */
const isNamed = (runDir: string, runId: string): boolean => {
  try {
    return fs.lstatSync(namedFile(runDir, runId)).isFile();
  } catch {
    return false;
  }
};

function isNoted(value: unknown): value is Array<[number, string]> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        Number.isSafeInteger(entry[0]) &&
        entry[0] > 1 &&
        typeof entry[1] === 'string' &&
        entry[1] !== '',
    )
  );
}

function parseRecord(value: unknown, runId: string): TurnRecord | undefined {
  const r = value as Record<string, unknown> | undefined;
  if (
    typeof r !== 'object' ||
    r === null ||
    r.runId !== runId ||
    typeof r.sessionKey !== 'string' ||
    typeof r.turnId !== 'string' ||
    typeof r.channelId !== 'string'
  ) {
    return undefined;
  }
  const turn = { runId, sessionKey: r.sessionKey, turnId: r.turnId, channelId: r.channelId };
  if (r.state === 'preparing') return { state: 'preparing', ...turn };
  if (
    r.state !== 'spawned' ||
    typeof r.pid !== 'number' ||
    !Number.isSafeInteger(r.pid) ||
    r.pid <= 1 ||
    typeof r.startedAt !== 'string' ||
    r.startedAt === '' ||
    typeof r.marker !== 'string' ||
    r.marker === '' ||
    typeof r.turnStartedAt !== 'number' ||
    !Number.isFinite(r.turnStartedAt) ||
    (r.born !== undefined && typeof r.born !== 'string') ||
    (r.noted !== undefined && !isNoted(r.noted))
  ) {
    return undefined;
  }
  return {
    state: 'spawned',
    ...turn,
    pid: r.pid,
    startedAt: r.startedAt,
    marker: r.marker,
    turnStartedAt: r.turnStartedAt,
    ...(typeof r.born === 'string' ? { born: r.born } : {}),
    ...(isNoted(r.noted) ? { noted: r.noted } : {}),
    ...(r.named === true ? { named: true as const } : {}),
  };
}

export interface UnreadableRecord {
  readonly unreadable: string;
  readonly reason: string;
}

export interface CliProcessLedger {
  /** Write the turn's `preparing` record (atomically, 0600). Throws when it cannot — its data connection must then not open. */
  prepare(record: Omit<PreparingRecord, 'state'>): void;
  /** Write the turn's `spawned` record over it (atomically, 0600). Throws when it cannot — the CLI must then not run. */
  record(record: Omit<CliProcessRecord, 'state' | 'noted' | 'named'>): void;
  /**
   * Write what the CLI of that run has started into its record. Why it could not, else undefined: the record does not count
   * as whole then. Who still knows those processes ends them and removes it; for anyone else the turn is never confirmed
   * over ({@link sweepOrphanClis}). Throws when not even that can be said of the record: then the turn must end while this
   * process knows.
   */
  addNoted(record: Omit<CliProcessRecord, 'state' | 'named'>): Error | undefined;
  /** Nothing of that run is left here, though its record is (its result could not be kept): nobody waits for it. */
  isOver(runId: string): void;
  /** Remove the record of that one run. */
  remove(runId: string): void;
  list(): TurnRecord[];
  /**
   * What on record may be a CLI of this session that still runs: `cli`, one that started; or a record (or the folder) that
   * cannot be read, which counts for every session, since whose it is cannot be told. `withinMs`: an answer from a look
   * that old is good enough (many turns that wait ask together, and a look reads every record).
   */
  leftFor(sessionKey: string, withinMs?: number): 'cli' | UnreadableRecord | undefined;
}

/** The record first: alone it would stand for a turn nobody can confirm. The other, alone, is swept away. */
function removeRecord(runDir: string, file: string, runId: string): void {
  fs.rmSync(file, { force: true });
  try {
    fs.rmSync(namedFile(runDir, runId), { force: true });
  } catch {
    // It stands for nothing any more.
  }
}

export function createCliProcessLedger(runDir: string): CliProcessLedger {
  const file = (runId: string) => {
    if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${JSON.stringify(runId)}`);
    return path.join(runDir, `turn-${runId}.json`);
  };
  // One line, `pid` before any other number and never last: the launch gate reads `"pid":<its own pid>,` in it. (The
  // pids of `noted` have no name there.)
  const write = (record: TurnRecord) => {
    makeDir(runDir, 0o700);
    writeFileAtomic(file(record.runId), `${JSON.stringify(record)}\n`, 0o600);
    lastLook = undefined;
  };
  /** What {@link CliProcessLedger.leftFor} saw last. Only this process writes records here: a write ends it. */
  let lastLook: ({ readonly at: number } & ReturnType<typeof look>) | undefined;
  const over = new Set<string>();
  const spawnedRecord = (record: Omit<CliProcessRecord, 'state' | 'named'>): CliProcessRecord => ({
    state: 'spawned',
    runId: record.runId,
    pid: record.pid,
    startedAt: record.startedAt,
    sessionKey: record.sessionKey,
    turnId: record.turnId,
    channelId: record.channelId,
    marker: record.marker,
    turnStartedAt: record.turnStartedAt,
    named: true,
    ...(record.born ? { born: record.born } : {}),
    ...(record.noted?.length ? { noted: record.noted } : {}),
  });
  /** The sessions with a CLI on record, and the first record (or the folder) nobody can read. */
  const look = (): { readonly sessions: ReadonlySet<string>; readonly unreadable?: UnreadableRecord } => {
    const sessions = new Set<string>();
    let names: string[];
    try {
      names = fs.readdirSync(runDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sessions };
      return { sessions, unreadable: { unreadable: runDir, reason: (error as Error).message } };
    }
    let unreadable: UnreadableRecord | undefined;
    for (const name of names) {
      const match = name.match(RECORD);
      if (!match) continue;
      const full = path.join(runDir, name);
      let reason = 'it is not a turn record';
      try {
        const record = parseRecord(JSON.parse(fs.readFileSync(full, 'utf8')), match[1]);
        if (record?.state === 'spawned' && !over.has(record.runId)) sessions.add(record.sessionKey);
        if (record) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // Gone meanwhile.
        reason = (error as Error).message;
      }
      unreadable ??= { unreadable: full, reason };
    }
    return { sessions, unreadable };
  };
  return {
    prepare(record) {
      write({
        state: 'preparing',
        runId: record.runId,
        sessionKey: record.sessionKey,
        turnId: record.turnId,
        channelId: record.channelId,
      });
    },
    record(record) {
      if (!record.startedAt) throw new Error(`no start time for pid ${record.pid}: not recorded`);
      if (!record.marker) throw new Error(`no turn marker for pid ${record.pid}: not recorded`);
      // First: the CLI runs as soon as its record is there, and a record without that file is confirmed by nobody else.
      makeDir(runDir, 0o700);
      fs.writeFileSync(namedFile(runDir, record.runId), '', { mode: 0o600 });
      write(spawnedRecord(record));
    },
    addNoted(record) {
      const named = namedFile(runDir, record.runId);
      fs.rmSync(named, { force: true });
      try {
        write(spawnedRecord(record));
        fs.writeFileSync(named, '', { mode: 0o600 });
        return undefined;
      } catch (error) {
        return error as Error;
      }
    },
    isOver(runId) {
      over.add(runId);
      lastLook = undefined;
    },
    remove(runId) {
      removeRecord(runDir, file(runId), runId);
      over.delete(runId);
    },
    list() {
      if (!fs.existsSync(runDir)) return [];
      const out: TurnRecord[] = [];
      for (const name of fs.readdirSync(runDir).sort()) {
        const match = name.match(RECORD);
        if (!match) continue;
        try {
          const record = parseRecord(readJsonFile(path.join(runDir, name)), match[1]);
          if (record) out.push(record);
        } catch {
          // Unreadable: not a record (the sweep removes it).
        }
      }
      return out;
    },
    leftFor(sessionKey, withinMs = 0) {
      if (!lastLook || performance.now() - lastLook.at >= withinMs) lastLook = { at: performance.now(), ...look() };
      // The unreadable one first: the session's own CLI ends by itself, that one is there until somebody removes it.
      return lastLook.unreadable ?? (lastLook.sessions.has(sessionKey) ? 'cli' : undefined);
    },
  };
}

/** How the sweep sees and signals processes; tests replace them. */
export interface ProcessHooks {
  readonly table?: () => Promise<ProcessRow[]>;
  readonly listSession?: (sid: number) => Promise<number[]>;
  /** Same-user processes holding `name=value`, started since `since` (default `markedProcesses`). */
  readonly findMarked?: (name: string, value: string, since: number) => Promise<number[]>;
  readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
  /** Signal a process group (default `kill(-pgid)`) — used only for a session that is still the CLI's. */
  readonly signalGroup?: (pgid: number, signal: NodeJS.Signals) => void;
  /** A process's start time as a record has it (default {@link processStartTime}). */
  readonly startTime?: (pid: number) => string | undefined;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** What this process knows of a CLI run of its own, as its executor sees it. */
export interface SeenRun {
  /** What the CLI has started, kept up to date; the record has what was there when it was written. */
  readonly noted: ReadonlyMap<number, string>;
  /** The look under way that may still add to it. */
  readonly looking: () => Promise<void> | undefined;
}

const sameEntries = (a: ReadonlyMap<number, string>, b: ReadonlyMap<number, string>) =>
  a.size === b.size && [...a].every(([pid, started]) => b.get(pid) === started);

export type SessionSweep = 'ended' | 'cleared' | 'reused' | 'blind';

interface SweepOptions {
  readonly graceMs: number;
  /** The longest ending one turn's processes may take (ms) — default `turn-end`'s DEFAULT_CLEANUP_DEADLINE_MS. */
  readonly cleanupDeadlineMs?: number;
  readonly hooks?: ProcessHooks;
  /** What this process knows of its own runs. */
  readonly seen?: (runId: string) => SeenRun | undefined;
  /** Why a turn could not be confirmed gone (a process list that failed, a process still there at the deadline). */
  readonly onError?: (message: string) => void;
}

/**
 * End everything of the turn a record names, by the executor's own judgment (`turn-end`). `ended`: something of it
 * still ran, and nothing does now; `cleared`: nothing of it ran any more; `reused`: the recorded pid is another process
 * now, and nothing of the turn ran; `blind`: a lookup failed, or something was still there at the cleanup deadline —
 * not confirmed.
 */
export async function sweepCliSession(record: CliProcessRecord, options: SweepOptions): Promise<SessionSweep> {
  const seen = options.seen?.(record.runId);
  let ended = false;
  let blind = false;
  for (;;) {
    const known = new Map(seen?.noted);
    const outcome = await sweepOnce(record, seen?.noted ?? new Map(record.noted), options);
    // One that could not tell gets one more try, for what a look still under way says: an agent that is revoked goes after
    // it. Not for ever: its CLI may be alive, and then there is always a look.
    if (blind && outcome === 'blind') return 'blind';
    blind = outcome === 'blind';
    ended ||= outcome === 'ended';
    // A look the executor began while the CLI ran may come in only now, and name a helper nothing else finds: then all
    // of it once more, from a new list (the pid may be another program's by now). Waited for only here, once the CLI is
    // dead: nothing holds the first signal back.
    const looking = seen?.looking();
    if (!looking && (!seen || sameEntries(known, seen.noted))) return ended && !blind ? 'ended' : outcome;
    await looking;
  }
}

/** One pass of {@link sweepCliSession}; `noted`: the descendants to look for besides the session and the marker. */
async function sweepOnce(
  record: CliProcessRecord,
  noted: ReadonlyMap<number, string>,
  options: SweepOptions,
): Promise<SessionSweep> {
  const hooks = options.hooks ?? {};
  const signal = hooks.signal ?? ((pid: number, sig: NodeJS.Signals) => signalPids([pid], sig));
  const listProcesses = hooks.table ?? processTableAsync;
  try {
    // The pid names the CLI's session (and its process group) only while it is not another process — a pid is not
    // reused while it names one. Without a process list that cannot be told: the session and group are left out, and
    // whatever the judgment then sees, the turn is not confirmed (a failed lookup is never read as pid reuse).
    let rows: ProcessRow[] | undefined;
    let listFailure = '';
    try {
      rows = await listProcesses();
    } catch (error) {
      rows = undefined;
      listFailure = (error as Error)?.message ?? String(error);
    }
    const leader = rows?.find((row) => row.pid === record.pid && !row.state?.startsWith('Z'));
    // An older agent's record has its start time in this machine's time zone alone: read so, too. None: it has ended since.
    const started = leader && (record.born ? leader.started : (hooks.startTime ?? processStartTime)(record.pid));
    if (leader && started === undefined && isProcessAlive(record.pid)) {
      rows = undefined;
      listFailure = 'its start time could not be read';
    }
    const sessionIsOurs =
      rows !== undefined && (started === undefined || started === (record.born ?? record.startedAt));
    const turn: TurnIdentity = {
      sid: sessionIsOurs ? record.pid : undefined,
      marker: record.marker,
      since: record.turnStartedAt,
      noted,
    };
    const lookups: TurnLookups = {
      listSession: hooks.listSession ?? ((sid: number) => sessionMembers(sid)),
      listProcesses,
      findMarked: hooks.findMarked ?? ((name, value, since) => markedProcesses(name, value, { since })),
      signal: (pids, sig) => {
        for (const pid of pids) signal(pid, sig);
      },
      signalGroup: sessionIsOurs
        ? (sig) => (hooks.signalGroup ?? ((pgid: number, s: NodeJS.Signals) => signalGroup(pgid, s)))(record.pid, sig)
        : undefined,
      sleep: hooks.sleep,
    };
    const end = await endTurnProcesses(turn, lookups, {
      killGraceMs: options.graceMs,
      deadlineMs: options.cleanupDeadlineMs,
      onBlind: (reason) => options.onError?.(reason),
    });
    if (rows === undefined) {
      // Its session was never read (its identity unverified): what is left in it — a child without the marker — was
      // not seen. Kept for a sweep that can read the list.
      options.onError?.(
        `cannot tell whether CLI pid ${record.pid}'s session is still its turn's (the process list failed: ${listFailure}); kept`,
      );
      return 'blind';
    }
    if (end === 'none') return sessionIsOurs ? 'cleared' : 'reused';
    if (end === 'ended') return 'ended';
    if (end === 'left')
      options.onError?.(`a process of CLI pid ${record.pid}'s turn was still there at the cleanup deadline`);
    return 'blind';
  } catch (error) {
    options.onError?.((error as Error).message);
    return 'blind';
  }
}

/** SIGTERM → SIGKILL grace the agent and uninstall give a recorded turn's processes (ms). */
export const SWEEP_KILL_GRACE_MS = 3_000;

export interface SweepResult {
  /** Runs whose turn still had processes, now ended. */
  readonly ended: string[];
  /** Runs whose recorded pid another process holds now (left alone). */
  readonly reused: string[];
  /** Runs kept: the turn's processes could not be confirmed gone, or its result could not be kept. */
  readonly kept: string[];
  /** Every record removed (nothing of the turn runs) — the turns the main side can be told about. */
  readonly cleared: TurnRecord[];
}

/**
 * Sweep every record in `runDir` except the runs in `exclude` (the turns still going here). Never throws for a process
 * list; throws when the folder is there and cannot be read (nothing was swept then).
 */
export async function sweepOrphanClis(
  runDir: string,
  options: SweepOptions & {
    readonly exclude?: ReadonlySet<string>;
    /**
     * Called with a record whose turn is confirmed gone, before the record is removed — to keep the turn's result
     * (`turn-reports.ts`). A throw keeps the record for the next try.
     */
    readonly onCleared?: (record: TurnRecord) => void;
    /** Called once its record is gone, in the same step. */
    readonly onRemoved?: (runId: string) => unknown;
  },
): Promise<SweepResult> {
  const result: SweepResult = { ended: [], reused: [], kept: [], cleared: [] };
  let names: string[];
  try {
    names = fs.readdirSync(runDir).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw error;
  }
  for (const name of names) {
    // What an agent left that ended while it removed a record.
    const named = name.match(NAMED);
    if (named && !names.includes(`turn-${named[1]}.json`)) {
      try {
        fs.rmSync(path.join(runDir, name), { force: true });
      } catch (error) {
        options.onError?.((error as Error).message); // The next sweep's: no process waits for it.
      }
    }
    const match = name.match(RECORD);
    if (!match) continue;
    const runId = match[1];
    if (options.exclude?.has(runId)) continue;
    const full = path.join(runDir, name);
    let record: TurnRecord | undefined;
    let problem = 'is not a turn record of its own';
    try {
      record = parseRecord(JSON.parse(fs.readFileSync(full, 'utf8')), runId);
    } catch (error) {
      // Gone meanwhile (its turn was settled): nothing to keep.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      record = undefined;
      problem = `cannot be read or parsed (${(error as Error).message})`;
    }
    if (!record) {
      // Named as a turn's record, but which turn — and whether its CLI still runs — cannot be told: never taken as
      // removable. Kept and not confirmed (the agent never writes one like it; remove it by hand once its CLI is known
      // to be gone).
      options.onError?.(`${full} ${problem}: kept, its turn not confirmed ended`);
      result.kept.push(runId);
      continue;
    }
    // A turn still preparing never ran a CLI (the launch gate execs one only on its run's spawned record): nothing to end.
    const outcome = record.state === 'preparing' ? 'cleared' : await sweepCliSession(record, options);
    if (outcome === 'blind') {
      result.kept.push(runId);
      continue;
    }
    const lacksNames = record.state === 'spawned' && record.named === true && !isNamed(runDir, runId);
    if (lacksNames && !options.seen?.(runId)) {
      options.onError?.(
        `${full}: what this CLI had started could not be written down, so nobody can tell that it is over: kept. Remove the file once nothing of it runs`,
      );
      result.kept.push(runId);
      continue;
    }
    if (outcome === 'reused') result.reused.push(runId);
    if (outcome === 'ended') result.ended.push(runId);
    try {
      options.onCleared?.(record);
      removeRecord(runDir, full, runId);
      options.onRemoved?.(runId);
    } catch (error) {
      // This one stays for the next try; the others go on.
      options.onError?.((error as Error).message);
      result.kept.push(runId);
      continue;
    }
    result.cleared.push(record);
  }
  return result;
}

export class AgentLockError extends Error {
  constructor(
    readonly holder: number,
    detail?: string,
  ) {
    super(
      detail ??
        (holder > 0
          ? `another soma-agent (pid ${holder}) already runs for this agent home`
          : 'another soma-agent is taking this agent home over right now'),
    );
    this.name = 'AgentLockError';
  }
}

/** Who holds (or claims) the lock: a process, named by its pid and its start time. */
export interface LockIdentity {
  readonly pid: number;
  readonly startedAt: string;
}

/** Whether a recorded owner still runs: `unknown` when it cannot be told (then nothing of it is taken over). */
export type OwnerState = 'alive' | 'dead' | 'unknown';

/** `alive` / `dead` from the OS: no process with that pid, a zombie, or one with another start time is `dead`. */
export function lockOwnerState(owner: LockIdentity): OwnerState {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    if (code !== 'EPERM') return 'unknown';
  }
  let out: string;
  try {
    out = execFileSync('ps', ['-o', 'stat=,lstart=', '-p', String(owner.pid)], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    out = '';
  }
  if (!out) {
    // ps found nothing: gone between the two looks — or ps failed. Only a second "no such process" says which.
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'dead';
    }
    return 'unknown';
  }
  const [stat, ...started] = out.split(/\s+/);
  if (stat.startsWith('Z')) return 'dead';
  return started.join(' ') === owner.startedAt ? 'alive' : 'dead';
}

export interface AgentLock {
  /** Whether the lock file is still this agent's (checked before anything destructive). */
  held(): boolean;
  release(): void;
}

export interface AgentLockOptions {
  /** This process (default: its pid and `ps` start time). Without a start time no lock is taken. */
  readonly self?: LockIdentity;
  /** Whether a recorded owner still runs (default {@link lockOwnerState}). */
  readonly ownerState?: (owner: LockIdentity) => OwnerState;
  /** Called between the steps of a takeover — `judged` (the owner is dead), `claimed` (the succession is ours). */
  readonly onStep?: (step: 'judged' | 'claimed') => void;
}

const LOCK = 'agent.lock';
/** How many dead claimants a takeover follows before it gives up (each one is a takeover that died half-way). */
const MAX_SUCCESSION_DEPTH = 8;

interface LockFile {
  readonly owner: LockIdentity;
  /** A digest of the file's text: names this one lock (or claim), never another made later. */
  readonly key: string;
}

/** The lock (or claim) file at `file`: undefined when there is none; throws {@link AgentLockError} when its owner cannot be told. */
function readLockFile(file: string): LockFile | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new AgentLockError(-1, `cannot read ${file}: ${(error as Error).message}`);
  }
  let value: Partial<LockIdentity> | undefined;
  try {
    value = JSON.parse(text) as Partial<LockIdentity>;
  } catch {
    value = undefined;
  }
  if (
    !value ||
    typeof value.pid !== 'number' ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.startedAt !== 'string' ||
    value.startedAt === ''
  ) {
    throw new AgentLockError(-1, `${file} does not name its owner (pid and start time): it is not taken over`);
  }
  return {
    owner: { pid: value.pid, startedAt: value.startedAt },
    key: createHash('sha256').update(text).digest('hex').slice(0, 32),
  };
}

/**
 * Who holds the one-agent lock in `runDir`, and whether it still runs — undefined when there is no lock. Throws
 * {@link AgentLockError} when the lock names no owner that can be checked.
 */
export function agentLockHolder(
  runDir: string,
  ownerState: (owner: LockIdentity) => OwnerState = lockOwnerState,
): { readonly owner: LockIdentity; readonly state: OwnerState } | undefined {
  const lock = readLockFile(path.join(runDir, LOCK));
  return lock ? { owner: lock.owner, state: ownerState(lock.owner) } : undefined;
}

/** Make a hard link `to` → `from`'s file; false when `to` exists (never overwrites). */
function linkNew(from: string, to: string): boolean {
  try {
    fs.linkSync(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Take the one-agent lock in `runDir`, or throw {@link AgentLockError}.
 *
 * The lock is `agent.lock`, naming its owner (pid, start time, a random token), made complete in one step: a hard link
 * of a fully written file (never overwrites). A lock is taken over only when its owner is confirmed dead; an owner that
 * cannot be identified, or whose state cannot be read, is never taken over. A takeover is a succession, claimed and
 * then completed:
 *
 *   1. claim: link a copy of this agent's lock as `agent.lock.succ-<key>`, `key` naming the dead lock's very file
 *      (a digest of its text). Only one contender can hold that claim; a claim already there whose claimant is
 *      alive means another agent is taking over (refused), and one whose claimant is dead (it died half-way) is
 *      claimed in turn — `succ-<claimant's key>` — up to {@link MAX_SUCCESSION_DEPTH};
 *   2. check: `agent.lock` is still that dead lock, and every dead claim on the way is still there unchanged — only
 *      the holder of the last claim could change any of them, and that is this agent;
 *   3. complete: rename the claim onto `agent.lock` (atomic), then remove the dead claims.
 *
 * A contender that judged a lock dead after another had already replaced it finds at step 2 that it is no longer
 * that lock, gives its claim up, and looks again — so whatever order contenders act in, at most one holds the lock.
 * A lock is released by its owner only (removed while it still names that owner).
 */
export function acquireAgentLock(runDir: string, options: AgentLockOptions = {}): AgentLock {
  const self: LockIdentity = options.self ?? { pid: process.pid, startedAt: processStartTime(process.pid) ?? '' };
  if (!self.startedAt) {
    throw new Error(
      `cannot read this process's start time (pid ${self.pid}): no lock is taken that another agent could not check`,
    );
  }
  const ownerState = options.ownerState ?? lockOwnerState;
  makeDir(runDir, 0o700);
  // The lock goes in the run folder itself, never through a link to somewhere else.
  const run = fs.lstatSync(runDir);
  if (run.isSymbolicLink() || !run.isDirectory()) {
    throw new AgentLockError(-1, `${runDir} is not a folder of its own (a link?): no lock is taken there`);
  }
  const lock = path.join(runDir, LOCK);
  const succession = (key: string) => path.join(runDir, `${LOCK}.succ-${key}`);
  const mine = JSON.stringify({ ...self, token: randomBytes(12).toString('hex') });
  const staged = path.join(runDir, `.${LOCK}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileAtomic(staged, mine, 0o600);
  const handle: AgentLock = {
    held: () => {
      try {
        return fs.readFileSync(lock, 'utf8') === mine;
      } catch {
        return false;
      }
    },
    release: () => {
      // Only this agent's successor could replace its lock, and that needs this agent dead: it is still ours.
      if (handle.held()) fs.rmSync(lock, { force: true });
    },
  };
  const refuseUnlessDead = (owner: LockIdentity) => {
    const state = ownerState(owner);
    if (state === 'alive') throw new AgentLockError(owner.pid);
    if (state === 'unknown') {
      throw new AgentLockError(
        owner.pid,
        `cannot tell whether soma-agent pid ${owner.pid} still holds this agent home: it is not taken over`,
      );
    }
  };
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (linkNew(staged, lock)) return handle;
      const current = readLockFile(lock);
      if (!current) continue; // Released meanwhile: try again.
      refuseUnlessDead(current.owner);
      options.onStep?.('judged');

      // 1. Claim the succession of that very lock — or of the dead claimant that holds it.
      const chain: Array<{ file: string; key: string }> = [];
      let claim: string | undefined;
      let target = current.key;
      for (let depth = 0; depth < MAX_SUCCESSION_DEPTH; depth += 1) {
        const file = succession(target);
        if (linkNew(staged, file)) {
          claim = file;
          break;
        }
        const claimant = readLockFile(file);
        if (!claimant) break; // Gone meanwhile: look again from the start.
        refuseUnlessDead(claimant.owner);
        chain.push({ file, key: claimant.key });
        target = claimant.key;
      }
      if (!claim) {
        if (chain.length >= MAX_SUCCESSION_DEPTH) {
          throw new AgentLockError(-1, `too many interrupted takeovers of ${lock}: remove the ${LOCK}.succ-* files`);
        }
        continue;
      }
      options.onStep?.('claimed');

      // 2. Is everything still as judged? Only the holder of the last claim — this agent — could have changed it.
      const unchanged =
        readLockFile(lock)?.key === current.key && chain.every((link) => readLockFile(link.file)?.key === link.key);
      if (!unchanged) {
        fs.rmSync(claim, { force: true }); // Ours: no one else writes a claim that exists.
        continue;
      }
      // 3. Complete: the claim becomes the lock in one step; the dead claims on the way go.
      fs.renameSync(claim, lock);
      for (const link of chain) fs.rmSync(link.file, { force: true });
      return handle;
    }
    throw new AgentLockError(-1);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}
