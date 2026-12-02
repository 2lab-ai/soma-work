/**
 * The node side of one remote CLI process (#1526): take a `spawn` frame, start this node's own Claude Code CLI for
 * it, and carry its stdio over the channel until it exits.
 *
 * What it decides, not the main side:
 * - the executable: its own copy for the requested `cliVersion` (`resolveCli`); the main side sends no command;
 * - the env: its own configuration (`baseEnv`: LLM endpoint and key, home, config dir, PATH) plus the session settings
 *   from the frame, minus every forbidden key (`wire-env.ts`) — whatever the main side put there;
 * - the folder: the `cwd` must already exist here; a missing one is refused, never created;
 * - the arguments: a credential inside them (an MCP server's env or headers in `--mcp-config`, the env in
 *   `--settings`) refuses the spawn — the main side should never have sent it (`wire-guard.ts`).
 *
 * What it guarantees:
 * - stderr is always read and forwarded (a CLI never blocks on a full stderr pipe); stdout stops while the main side
 *   asks it to (`flow`) and drains at the end;
 * - one `exit` frame, after the last output; `error` first when the CLI could not be started;
 * - the CLI runs in a process group of its own. `SIGKILL` ends the whole tree (children that left the group
 *   included, found through `ps`); other signals go to the CLI itself, as the SDK sends them to a local CLI. When the
 *   turn starts to end (stdin EOF, a kill) the executor notes the CLI's descendants; after the CLI exits it ends what
 *   it left in its group and those noted descendants still running (same pid and command — a reused pid is left
 *   alone). A channel lost before the exit ends the tree: SIGTERM, then SIGKILL after `killGraceMs`;
 * - a spawn frame the executor cannot start (the OS call itself rejects it) fails that channel only.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FrameChannel } from './channel';
import { type Frame, fromWireData, MAX_FRAME_DATA_BYTES, type SpawnFrame, toWireData } from './frames';
import {
  DARWIN_PERL,
  descendantPids,
  IncompleteScanError,
  markedProcesses,
  type ProcessRow,
  processInspectionProblem,
  processTable,
  processTableAsync,
  SESSION_LIST_TIMEOUT_MS,
  sessionMembers,
  signalGroup,
  signalPids,
} from './process-tree';
import { dropForbiddenEnv } from './wire-env';
import { inspectSpawnFrame } from './wire-guard';

/** Default time a CLI tree gets between SIGTERM and SIGKILL when its channel is lost (ms). */
export const DEFAULT_KILL_GRACE_MS = 3_000;
/** Default interval at which a running CLI's descendants are noted (ms). */
export const DEFAULT_WATCH_MS = 250;
/** How long a CLI that broke its own stdin is given to exit before the channel fails (ms). */
const STDIN_FAILURE_GRACE_MS = 500;
/** Default send backlog (bytes queued on the channel) above which the CLI's stdout is held. */
export const DEFAULT_BACKLOG_HIGH_BYTES = 8 * 1024 * 1024;
/** The hard cap on the send backlog, as a multiple of the high bound: past it the turn fails at once. */
export const DEFAULT_BACKLOG_HARD_FACTOR = 2;
/** Default time the backlog may stay above the bound before the turn fails (ms). */
export const DEFAULT_BACKLOG_TIMEOUT_MS = 60_000;
/**
 * The env var a node puts on every CLI it starts, with a fresh random value per turn: whatever keeps it — however far
 * it went (another session, another group) — is found and ended with the turn. Set by the node, never from the wire
 * (`SOMA_*` is dropped there).
 */
export const TURN_MARKER_ENV = 'SOMA_NODE_TURN';
/**
 * How many complete, empty scans in a row confirm that nothing of a turn is left; also the fewest scans a SIGTERM
 * grace covers, however slow a scan is on a loaded node (a grace is max(`killGraceMs`, this many slowest scans)).
 */
export const MIN_CONFIRMATION_SCANS = 3;
/**
 * The longest the cleanup after a CLI's exit may take (ms): what it still finds then gets SIGKILL and the exit says
 * `cleared: false`.
 */
export const DEFAULT_CLEANUP_DEADLINE_MS = 20_000;
/** How long after the cleanup the CLI's pipes may stay open (a child holding them) before the exit is sent anyway (ms). */
const PIPE_CLOSE_WAIT_MS = 2_000;

export interface NodeExecutorConfig {
  /** The CLI's base environment on this node — the node's own settings, credentials and paths. */
  readonly baseEnv: Readonly<Record<string, string>>;
  /** This node's executable for a Claude Code version, or undefined when it has none. */
  readonly resolveCli: (cliVersion: string) => string | undefined;
  /** SIGTERM → SIGKILL grace for a CLI tree whose channel is lost (ms). Default {@link DEFAULT_KILL_GRACE_MS}. */
  readonly killGraceMs?: number;
  /** The longest the cleanup after the CLI's exit may take (ms). Default {@link DEFAULT_CLEANUP_DEADLINE_MS}. */
  readonly cleanupDeadlineMs?: number;
  /** How often a running CLI's descendants are noted (ms). Default {@link DEFAULT_WATCH_MS}. */
  readonly watchMs?: number;
  /**
   * Where this node keeps its working folders. A missing working folder inside it is made (0700) before the CLI
   * starts; outside it — or reached through a link out of it — a missing one is refused. Without a root, a missing
   * folder is always refused.
   */
  readonly workRoot?: string;
  /** The live members of a session (default: the OS's own session ids — see `sessionMembers`). Tests replace it. */
  readonly listSession?: (sid: number) => Promise<number[]>;
  /** The process list with start times (default `processTableAsync`). Tests replace it. */
  readonly listProcesses?: () => Promise<ProcessRow[]>;
  /** Same-user processes holding the turn marker (default `markedProcesses`). Tests replace it. */
  readonly findMarked?: (name: string, value: string) => Promise<number[]>;
  /**
   * The Perl that reads session ids and environments on macOS (default Apple's `DARWIN_PERL`, never the one on PATH):
   * checked for real before a spawn, then used by the default session and marker reads. Tests replace it.
   */
  readonly perl?: string;
  /** Hold the CLI's stdout while the channel's send backlog is above this (bytes). */
  readonly backlogHighBytes?: number;
  /** Fail the turn when the backlog stays above the bound this long (ms). */
  readonly backlogTimeoutMs?: number;
  /** Fail the turn at once — no more is queued — when the backlog passes this (bytes). Default 2× the high bound. */
  readonly backlogHardBytes?: number;
  readonly onEvent?: (event: NodeExecutorEvent) => void;
}

export type NodeExecutorEvent =
  | { readonly type: 'created-cwd'; readonly turnId: string; readonly cwd: string }
  | { readonly type: 'spawned'; readonly pid: number; readonly turnId: string; readonly cwd: string }
  | { readonly type: 'refused'; readonly turnId?: string; readonly reason: string }
  | { readonly type: 'exited'; readonly pid: number; readonly code: number | null; readonly signal: string | null }
  | { readonly type: 'channel-lost'; readonly pid: number; readonly reason: string }
  /** `ps` failed while cleaning up: escaped descendants may survive (the CLI and its group were still signalled). */
  | { readonly type: 'cleanup-blind'; readonly pid: number; readonly reason: string };

function onPath(program: string): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, program), fs.constants.X_OK);
      return true;
    } catch {
      // Not in this directory.
    }
  }
  return false;
}

/**
 * Why this node cannot see its processes, their sessions and environments, or undefined when it can: `ps` on PATH,
 * then the reads themselves run on this process (Apple's `/usr/bin/perl` on macOS, `/proc` on Linux — see
 * `processInspectionProblem`).
 */
function processAccessProblem(perl: string): string | undefined {
  if (!onPath('ps')) return 'ps is not on PATH';
  return processInspectionProblem(perl);
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * The working folder, ready to use, or why not. A missing one is made inside `workRoot` only: the target must lie in
 * the root as written and as resolved through links (its nearest existing ancestor's real path).
 */
function prepareWorkingDirectory(cwd: string, workRoot: string | undefined): { problem?: string; created?: boolean } {
  if (!cwd || !path.isAbsolute(cwd))
    return { problem: `working directory ${JSON.stringify(cwd)} is not an absolute path` };
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(cwd);
  } catch {
    stat = undefined;
  }
  if (stat) return stat.isDirectory() ? {} : { problem: `working directory ${cwd} is not a directory` };
  if (!workRoot) return { problem: `working directory ${cwd} does not exist on this node` };
  let root: string;
  try {
    root = fs.realpathSync(workRoot);
  } catch {
    return { problem: `working directory ${cwd} does not exist, and this node's work root is missing` };
  }
  const target = path.resolve(cwd);
  if (!isWithin(path.resolve(workRoot), target) && !isWithin(root, target)) {
    return { problem: `working directory ${cwd} does not exist and is outside this node's work root` };
  }
  let ancestor = path.dirname(target);
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
  let real: string;
  try {
    real = fs.realpathSync(ancestor);
  } catch {
    return { problem: `working directory ${cwd} could not be resolved on this node` };
  }
  if (!isWithin(root, real)) return { problem: `working directory ${cwd} would lead out of this node's work root` };
  try {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  } catch (error) {
    return { problem: `working directory ${cwd} could not be made: ${(error as Error).message}` };
  }
  return { created: true };
}

/** Serve one CLI process over `channel`. The channel's first frame must be `spawn`. */
export function serveProcessChannel(channel: FrameChannel, config: NodeExecutorConfig): void {
  const killGraceMs = config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const cleanupDeadlineMs = config.cleanupDeadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS;
  let started = false;
  let child: ChildProcess | undefined;
  let pid: number | undefined;
  let exited = false;
  let exitSent = false;
  let pausedByMain = false;
  /** This turn's marker value (see {@link TURN_MARKER_ENV}). */
  let marker: string | undefined;
  /** When this turn's CLI was started (ms): a process older than that cannot be the turn's. */
  let cliStartedAt = 0;
  let heldByBacklog = false;
  /** The SIGKILL a lost channel schedules after the grace; cancelled once the cleanup confirmed nothing is left. */
  let lostChannelKill: ReturnType<typeof setTimeout> | undefined;

  const emit = (event: NodeExecutorEvent) => {
    try {
      config.onEvent?.(event);
    } catch {
      // Observability must not change what the executor does.
    }
  };

  const backlogHard =
    config.backlogHardBytes ?? (config.backlogHighBytes ?? DEFAULT_BACKLOG_HIGH_BYTES) * DEFAULT_BACKLOG_HARD_FACTOR;
  let overCap = false;
  const sendData = (type: 'stdout' | 'stderr', chunk: Buffer) => {
    for (let at = 0; at < chunk.length; at += MAX_FRAME_DATA_BYTES) {
      if (overCap) return; // Still read (the pipes must drain), no longer queued.
      if ((channel.bufferedAmount ?? 0) > backlogHard) {
        // A peer that does not read: stop queueing now, end the turn, and let the main side fail it on the close.
        overCap = true;
        channel.close(`send backlog over the hard cap of ${backlogHard} bytes`);
        signalTree('SIGKILL');
        return;
      }
      channel.send({ type, data: toWireData(chunk.subarray(at, at + MAX_FRAME_DATA_BYTES)) });
    }
  };

  const refuse = (reason: string, turnId?: string) => {
    channel.send({ type: 'error', message: reason });
    // Nothing ran: nothing can be left behind.
    channel.send({ type: 'exit', code: null, signal: null, cleared: true });
    emit({ type: 'refused', turnId, reason });
    channel.close('refused');
  };

  /** The CLI's descendants seen so far (pid → start time), to end the ones that outlive it. */
  const noted = new Map<number, string>();

  /** The process table, or undefined (reported) when `ps` fails mid-turn — cleanup then signals what it still can. */
  const table = (): ProcessRow[] | undefined => {
    try {
      return processTable();
    } catch (error) {
      if (pid !== undefined) emit({ type: 'cleanup-blind', pid, reason: (error as Error).message });
      return undefined;
    }
  };

  const noteFrom = (rows: readonly ProcessRow[]) => {
    if (pid === undefined) return;
    for (const descendant of descendantPids(pid, rows)) {
      const row = rows.find((r) => r.pid === descendant);
      if (row) noted.set(descendant, row.started);
    }
  };

  /** Note the CLI's current descendants now (while it runs, the parent links still lead to them). */
  const noteDescendants = () => {
    if (pid === undefined || exited) return;
    const rows = table();
    if (rows) noteFrom(rows);
  };

  /**
   * The same, in the background — for the regular watch and output, which must not stall the other channels. A list
   * still being taken when the CLI exits is waited for by the cleanup (`endSession`), so what it finds gets the same
   * SIGTERM, grace and SIGKILL as the rest — never a signal of its own.
   */
  let noting: Promise<void> | undefined;
  const noteDescendantsSoon = () => {
    if (pid === undefined || exited || noting) return;
    noting = listProcesses()
      .then(noteFrom)
      .catch((error: Error) => {
        if (pid !== undefined) emit({ type: 'cleanup-blind', pid, reason: error.message });
      })
      .finally(() => {
        noting = undefined;
      });
  };

  /**
   * Signal the noted descendants that are still the same processes (same pid, same start time — an exec keeps both,
   * a pid the OS gave to another program does not).
   */
  const signalSurvivorsIn = (rows: readonly ProcessRow[], signal: NodeJS.Signals) => {
    const same = [...noted].filter(([p, started]) => rows.some((row) => row.pid === p && row.started === started));
    signalPids(
      same.map(([p]) => p),
      signal,
    );
  };
  const signalNotedSurvivors = (signal: NodeJS.Signals) => {
    if (noted.size === 0) return;
    const rows = table();
    if (rows) signalSurvivorsIn(rows, signal);
  };

  /**
   * Every process of the CLI's tree. While the CLI runs: itself, its descendants and its process group. Always: the
   * noted descendants that still run as the same program. After the exit the group was already swept, and the CLI's
   * pid may belong to another program by now, so neither is signalled again.
   */
  const signalTree = (signal: NodeJS.Signals) => {
    if (pid === undefined) return;
    if (!exited) {
      noteDescendants();
      signalPids([pid], signal);
      signalGroup(pid, signal);
    }
    signalNotedSurvivors(signal);
  };

  const perl = config.perl ?? DARWIN_PERL;
  const listSession = config.listSession ?? ((sid: number) => sessionMembers(sid, SESSION_LIST_TIMEOUT_MS, perl));
  const listProcesses = config.listProcesses ?? processTableAsync;
  const findMarked =
    config.findMarked ?? ((name: string, value: string) => markedProcesses(name, value, { since: cliStartedAt, perl }));

  /** Signal every process of the CLI's session (it leads one: its pid is the session id). False when unreadable. */
  const signalSession = async (signal: NodeJS.Signals): Promise<boolean> => {
    if (pid === undefined) return true;
    try {
      signalPids(await listSession(pid), signal);
      return true;
    } catch (error) {
      emit({ type: 'cleanup-blind', pid, reason: (error as Error).message });
      return false;
    }
  };

  /**
   * Everything that belongs to the turn and still runs: the CLI's session members, every noted descendant that is
   * still the same process (pid and start time), and every same-user process holding the turn marker. A source that
   * cannot be read is named in `failures`; what the others found is still returned (and ended). The noted descendants
   * need the process list: without it their identity cannot be checked, so none of them is returned.
   */
  const turnProcesses = async (
    sid: number,
  ): Promise<{ found: number[]; failures: string[]; rows: readonly ProcessRow[] | undefined }> => {
    const [members, rows, marked] = await Promise.allSettled([
      listSession(sid),
      listProcesses(),
      marker ? findMarked(TURN_MARKER_ENV, marker) : Promise.resolve([]),
    ]);
    const failures = [members, rows, marked].flatMap((result) =>
      result.status === 'rejected' ? [(result.reason as Error)?.message ?? String(result.reason)] : [],
    );
    const all = new Set<number>([
      ...(members.status === 'fulfilled' ? members.value : []),
      ...(marked.status === 'fulfilled' ? marked.value : []),
      // An incomplete marker scan still names what it found marked: those are ended too (the exit stays unconfirmed).
      ...(marked.status === 'rejected' && marked.reason instanceof IncompleteScanError ? marked.reason.found : []),
    ]);
    if (rows.status === 'fulfilled') {
      for (const [p, started] of noted) {
        if (rows.value.some((row) => row.pid === p && row.started === started && !row.state.startsWith('Z'))) {
          all.add(p);
        }
      }
    }
    all.delete(process.pid);
    return { found: [...all], failures, rows: rows.status === 'fulfilled' ? rows.value : undefined };
  };

  /**
   * After the CLI exits: end everything of the turn and confirm that nothing of it is left. A loop of scans, each
   * reading the whole set again: whatever a scan finds — first or late, a replacement included — becomes a target
   * (identity: pid and start time) that gets SIGTERM, then SIGKILL after the grace (at least `killGraceMs`, and at least
   * MIN_CONFIRMATION_SCANS scans at the speed measured); each signal goes only to a target that is still the same
   * process (pid and start time), read again right before it, or — when that read fails, or its start time was never
   * read — that this scan found. A target nothing vouches for gets no signal of its own: it stays, and the exit says
   * `cleared: false`. True once MIN_CONFIRMATION_SCANS complete scans in a row find nothing and no target is left.
   * False at the cleanup deadline (what is still found then gets SIGKILL) or when a lookup fails: what the other
   * lookups found and the CLI's process group (its members cannot be watched then) still get SIGTERM, the grace and
   * SIGKILL first.
   */
  const endSession = async (): Promise<boolean> => {
    if (pid === undefined) return true;
    const sid = pid;
    const deadline = Date.now() + cleanupDeadlineMs;
    // A descendant list taken while the CLI ran may still be on its way: what it finds is part of the set.
    await noting;
    let slowestScanMs = 0;
    let blind = false;
    const fail = (reason: string) => {
      if (blind) return;
      blind = true;
      emit({ type: 'cleanup-blind', pid: sid, reason });
    };
    /** What is being ended: pid → its start time (when known) and when it got SIGTERM. */
    const targets = new Map<number, { started?: string; termAt?: number }>();
    let groupTermAt: number | undefined;
    const grace = () => Math.max(killGraceMs, MIN_CONFIRMATION_SCANS * slowestScanMs);
    const isSame = (target: { started?: string }, row: ProcessRow | undefined) =>
      row !== undefined &&
      !row.state.startsWith('Z') &&
      (target.started === undefined || target.started === row.started);
    /**
     * Signals the targets that are still the same processes (read again now); drops the ones that are not. A target
     * whose pid and start time cannot be checked now (the read fails, or its start time was never read) is signalled
     * only when this scan found it (`current`): a pid from an earlier scan may be another program's by now.
     */
    const signalTargets = async (
      pids: readonly number[],
      signal: NodeJS.Signals,
      current: ReadonlySet<number>,
    ): Promise<number[]> => {
      if (pids.length === 0) return [];
      let rows: readonly ProcessRow[] | undefined;
      try {
        rows = await listProcesses();
      } catch (error) {
        fail((error as Error).message);
      }
      const signalled: number[] = [];
      for (const target of pids) {
        const known = targets.get(target);
        if (!known) continue;
        if (rows) {
          const row = rows.find((r) => r.pid === target);
          if (!isSame(known, row)) {
            targets.delete(target);
            continue;
          }
          if (known.started === undefined) {
            if (!current.has(target)) continue;
            known.started = row?.started;
          }
        } else if (!current.has(target)) continue;
        signalled.push(target);
      }
      signalPids(signalled, signal);
      return signalled;
    };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
    try {
      let emptyInARow = 0;
      for (;;) {
        const begun = Date.now();
        const { found, failures, rows } = await turnProcesses(sid);
        const current = new Set(found);
        slowestScanMs = Math.max(slowestScanMs, Date.now() - begun);
        if (failures.length > 0) fail(failures.join('; '));
        // A target this scan's list shows gone (or as another program) is done with.
        if (rows) {
          for (const [target, known] of targets) {
            if (
              !isSame(
                known,
                rows.find((r) => r.pid === target),
              )
            )
              targets.delete(target);
          }
        }
        for (const target of found) {
          if (!targets.has(target)) targets.set(target, { started: rows?.find((r) => r.pid === target)?.started });
        }
        // One scan is not atomic (a process can be handed off between its listing and its inspection): only
        // MIN_CONFIRMATION_SCANS complete, empty scans in a row confirm.
        emptyInARow = found.length === 0 && targets.size === 0 && !blind ? emptyInARow + 1 : 0;
        if (emptyInARow >= MIN_CONFIRMATION_SCANS) return true;
        const now = Date.now();
        if (now >= deadline) {
          await signalTargets([...targets.keys()], 'SIGKILL', current);
          if (blind) signalGroup(sid, 'SIGKILL');
          return false;
        }
        const due = [...targets].filter(([, known]) => known.termAt !== undefined && now - known.termAt >= grace());
        await signalTargets(
          due.map(([target]) => target),
          'SIGKILL',
          current,
        );
        const fresh = [...targets].filter(([, known]) => known.termAt === undefined).map(([target]) => target);
        const termed = await signalTargets(fresh, 'SIGTERM', current);
        // A grace starts when its SIGTERM goes out, not when this round began: the reads before it may have been slow.
        const termedAt = Date.now();
        for (const target of termed) {
          const known = targets.get(target);
          if (known) known.termAt = termedAt;
        }
        if (blind) {
          if (groupTermAt === undefined) {
            signalGroup(sid, 'SIGTERM');
            groupTermAt = Date.now();
          } else if (now - groupTermAt >= grace()) {
            signalGroup(sid, 'SIGKILL');
            // A source that cannot be read never confirms: once all that is known has had its grace and SIGKILL,
            // waiting longer would only delay the exit.
            const allKilled = [...targets.values()].every(
              (known) => known.termAt !== undefined && now - known.termAt >= grace(),
            );
            if (allKilled) return false;
          }
        }
        await pause();
      }
    } catch (error) {
      emit({ type: 'cleanup-blind', pid: sid, reason: (error as Error).message });
      signalGroup(sid, 'SIGKILL');
      return false;
    }
  };

  const sendExit = (code: number | null, signal: string | null, cleared: boolean) => {
    if (exitSent) return;
    exitSent = true;
    channel.send({ type: 'exit', code, signal, cleared });
    if (pid !== undefined) emit({ type: 'exited', pid, code, signal });
    channel.close('exited');
  };

  const start = (frame: SpawnFrame) => {
    // Without a process list, what a CLI starts outside its group could not be ended: take no work rather than leak it.
    const blind = processAccessProblem(perl);
    if (blind) {
      return refuse(
        `this node cannot list its processes, their sessions and environments (ps, perl or /proc), so it could not clean up after the CLI: ${blind}`,
        frame.turnId,
      );
    }
    // Forbidden env keys are dropped below; a credential inside the arguments cannot be dropped, so the spawn is refused.
    const carried = inspectSpawnFrame({ cwd: frame.cwd, args: frame.args, env: {} });
    if (carried.length > 0) return refuse(`refused: the spawn frame carries ${carried.join(', ')}`, frame.turnId);
    const executable = config.resolveCli(frame.cliVersion);
    if (!executable) return refuse(`this node has no Claude Code CLI version ${frame.cliVersion}`, frame.turnId);
    const folder = prepareWorkingDirectory(frame.cwd, config.workRoot);
    if (folder.problem) return refuse(folder.problem, frame.turnId);
    if (folder.created) emit({ type: 'created-cwd', turnId: frame.turnId, cwd: frame.cwd });

    marker = randomBytes(16).toString('hex');
    cliStartedAt = Date.now();
    const env = { ...config.baseEnv, ...dropForbiddenEnv(frame.env), [TURN_MARKER_ENV]: marker };
    let proc: ChildProcess;
    try {
      proc = spawn(executable, [...frame.args], {
        cwd: frame.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A process group of its own: the tree can be signalled as a whole, and leftovers found after the exit.
        detached: true,
        windowsHide: true,
      });
    } catch (error) {
      // Rejected before any process existed (a NUL in an argument, an invalid option): this turn fails, not the node.
      return refuse(`could not start the CLI: ${(error as Error).message}`, frame.turnId);
    }
    child = proc;
    pid = proc.pid;

    proc.on('error', (error) => {
      if (pid === undefined && !exitSent) {
        // Never started (no such executable, no permission): the same answer as a refused spawn.
        exitSent = true;
        refuse(`could not start the CLI: ${error.message}`, frame.turnId);
      }
    });
    if (pid === undefined) return;
    emit({ type: 'spawned', pid, turnId: frame.turnId, cwd: frame.cwd });

    // A CLI that broke its own stdin while still running would leave every later control answer undelivered: unless it
    // exits right away (EPIPE on the way out is ordinary), the channel fails and the CLI tree is ended.
    let stdinFailed = false;
    proc.stdin?.on('error', (error) => {
      if (stdinFailed || exited) return;
      stdinFailed = true;
      setTimeout(() => {
        if (exited) return;
        channel.send({ type: 'error', message: `the CLI's stdin failed while it still runs: ${error.message}` });
        signalTree('SIGKILL');
      }, STDIN_FAILURE_GRACE_MS);
    });
    // While the CLI runs, note its descendants now and then: one that leaves its process group is still found later.
    const watch = setInterval(noteDescendantsSoon, config.watchMs ?? DEFAULT_WATCH_MS);
    watch.unref?.();
    // Output often comes right before a CLI leaves: note its descendants then too (at most once per watch interval).
    let lastOutputNote = 0;
    proc.stdout?.on('data', (chunk: Buffer) => {
      sendData('stdout', chunk);
      holdForBacklog();
      const now = Date.now();
      if (now - lastOutputNote >= (config.watchMs ?? DEFAULT_WATCH_MS)) {
        lastOutputNote = now;
        noteDescendantsSoon();
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      sendData('stderr', chunk);
      // stderr is never held (a CLI must not block on it), but it fills the same backlog: it starts the same deadline.
      holdForBacklog();
    });

    // Node-side flow control: the CLI's stdout is held while the main side asked for a pause, or while this end's own
    // send backlog is over the bound (a slow link); a backlog that stays over it too long fails the turn.
    const high = config.backlogHighBytes ?? DEFAULT_BACKLOG_HIGH_BYTES;
    const backlogTimeoutMs = config.backlogTimeoutMs ?? DEFAULT_BACKLOG_TIMEOUT_MS;
    let backlogPoll: ReturnType<typeof setInterval> | undefined;
    const holdForBacklog = () => {
      if (backlogPoll || exited || (channel.bufferedAmount ?? 0) <= high) return;
      heldByBacklog = true;
      proc.stdout?.pause();
      const since = Date.now();
      backlogPoll = setInterval(() => {
        if (exited || exitSent) {
          clearInterval(backlogPoll);
          return;
        }
        if ((channel.bufferedAmount ?? 0) <= high / 4) {
          clearInterval(backlogPoll);
          backlogPoll = undefined;
          heldByBacklog = false;
          if (!pausedByMain) proc.stdout?.resume();
        } else if (Date.now() - since > backlogTimeoutMs) {
          clearInterval(backlogPoll);
          channel.send({
            type: 'error',
            message: `the send backlog stayed over ${high} bytes for ${backlogTimeoutMs} ms`,
          });
          signalTree('SIGKILL');
        }
      }, 50);
    };

    let pipesClosed: () => void = () => {};
    const pipesDone = new Promise<void>((resolve) => {
      pipesClosed = resolve;
    });
    let exitStatus: { code: number | null; signal: string | null } = { code: null, signal: null };
    proc.once('exit', (code, signal) => {
      clearInterval(watch);
      exited = true;
      exitStatus = { code, signal };
      // Whatever the CLI left in its session is an orphan now: end it all and confirm, then report the exit.
      const cleared = endSession();
      // The CLI is gone, so what is still in the pipe is bounded: let it out even if a pause is in force.
      proc.stdout?.resume();
      // What the turn's processes write while they are being ended (their grace) is read and sent; the pipes are
      // given up only a little after the cleanup is over (bounded by its deadline), and the exit goes out last.
      void cleared.then(async (confirmed) => {
        const closeWait = setTimeout(() => {
          proc.stdout?.destroy();
          proc.stderr?.destroy();
          pipesClosed();
        }, PIPE_CLOSE_WAIT_MS);
        await pipesDone;
        clearTimeout(closeWait);
        // Nothing of the turn is left: a lost channel's pending SIGKILL would only find the old session id, which
        // the OS may have given to another program by then.
        if (confirmed) clearTimeout(lostChannelKill);
        sendExit(exitStatus.code, exitStatus.signal, confirmed);
      });
    });
    proc.once('close', () => pipesClosed());
  };

  const onFrame = (frame: Frame) => {
    if (!started) {
      started = true;
      if (frame.type !== 'spawn') {
        refuse(`protocol: the first frame must be spawn, not ${frame.type}`);
        return;
      }
      start(frame);
      return;
    }
    const proc = child;
    if (!proc || exitSent) return;
    switch (frame.type) {
      case 'stdin':
        if (!exited && proc.stdin && !proc.stdin.destroyed) proc.stdin.write(fromWireData(frame.data));
        return;
      case 'stdin-end':
        // The turn starts to end: note what the CLI runs now, in case it exits leaving some of it behind.
        noteDescendantsSoon();
        proc.stdin?.end();
        return;
      case 'kill':
        if (exited) return;
        if (frame.signal === 'SIGKILL') {
          signalTree('SIGKILL');
          void signalSession('SIGKILL');
        } else {
          noteDescendants();
          try {
            proc.kill(frame.signal);
          } catch {
            // Gone already: its exit is on its way.
          }
        }
        return;
      case 'flow':
        if (exited) return;
        pausedByMain = frame.state === 'pause';
        if (pausedByMain) proc.stdout?.pause();
        else if (!heldByBacklog) proc.stdout?.resume();
        return;
      default:
        // Only the node sends the other frame types: a main side that sends them is not speaking this protocol.
        channel.send({ type: 'error', message: `protocol: unexpected ${frame.type} frame from the main side` });
        channel.close('protocol');
    }
  };

  channel.onFrame((frame: Frame) => {
    try {
      onFrame(frame);
    } catch (error) {
      // Nothing one channel sends may take the node agent (and every other channel's CLI) down: this one fails.
      channel.send({ type: 'error', message: `node executor failed: ${(error as Error).message}` });
      if (pid === undefined) channel.send({ type: 'exit', code: null, signal: null, cleared: true });
      channel.close('executor error');
    }
  });

  channel.onClose((info) => {
    if (pid === undefined || exited) return;
    emit({ type: 'channel-lost', pid, reason: info.reason });
    signalTree('SIGTERM');
    void signalSession('SIGTERM');
    lostChannelKill = setTimeout(() => {
      // Still running → the whole tree; already gone → only the noted descendants that still run as the same program.
      // The session gets its SIGKILL either way (the exit handler also ends whatever is left once the CLI is gone).
      signalTree('SIGKILL');
      void signalSession('SIGKILL');
    }, killGraceMs);
  });
}
