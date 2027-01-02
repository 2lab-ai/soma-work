/**
 * The node side of one remote CLI process (#1526): take a `spawn` frame, start this node's own Claude Code CLI for
 * it, and carry its stdio over the channel until it exits.
 *
 * What it decides, not the main side:
 * - the executable: its own copy for the requested `cliVersion` (`resolveCli`); the main side sends no command;
 * - the env: its own configuration (`baseEnv`: LLM endpoint and key, home, config dir, PATH) plus the session settings
 *   from the frame, minus every forbidden key (`wire-env.ts`) — whatever the main side put there;
 * - the folder: relative to its work root (#1533), joined to it; its real path must lie below the root (an existing one
 *   outside, or reached through a link out of it, is refused), and a missing one is made there. Without a work root
 *   only an existing absolute folder is taken;
 * - the profile (#1533): what its own preparation adds to the arguments before the CLI starts (`materialize` — its
 *   plugin copies, its project config root, the turn's uploads); a frame asking for one where there is none is refused;
 * - RN-9 (#1540, D6): a chosen checkout (`spawn.checkout` — `cwd` is then the checkout, an absolute path in its allowed
 *   root) — checked on this node's own disk before anything else of the turn is made (`checkCheckout`: its allowed
 *   root, no link on its way, the top of a git checkout), the card's folder (`checkout.cardFolder`, relative to the work
 *   root) still made — its uploads land there — and both held to what was checked until the CLI starts in the
 *   checkout. A node that cannot check one refuses the spawn;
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
import { CHECKOUT_REFUSED_REASON } from './checkout-git';
import {
  type Frame,
  fromWireData,
  isNodeRelativePath,
  MAX_FRAME_DATA_BYTES,
  type SpawnCheckout,
  type SpawnFrame,
  toWireData,
} from './frames';
import {
  DARWIN_PERL,
  descendantPids,
  markedProcesses,
  type ProcessRow,
  processInspectionProblem,
  processListingProblem,
  processTable,
  processTableAsync,
  SESSION_LIST_TIMEOUT_MS,
  sessionMembers,
  signalGroup,
  signalPids,
} from './process-tree';
import { DEFAULT_CLEANUP_DEADLINE_MS, endTurnProcesses, TURN_MARKER_ENV } from './turn-end';
import { dropForbiddenEnv } from './wire-env';
import { inspectSpawnFrame } from './wire-guard';

export { DEFAULT_CLEANUP_DEADLINE_MS, MIN_CONFIRMATION_SCANS, TURN_MARKER_ENV } from './turn-end';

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
/** The most frames held while a turn's profile is made (#1533) — the SDK sends a few before the CLI answers. */
const MAX_HELD_FRAMES = 4096;
/** How long after the cleanup the CLI's pipes may stay open (a child holding them) before the exit is sent anyway (ms). */
const PIPE_CLOSE_WAIT_MS = 2_000;

export interface NodeExecutorConfig {
  /** The CLI's base environment on this node — the node's own settings, credentials and paths. */
  readonly baseEnv: Readonly<Record<string, string>>;
  /**
   * The env this node adds for one turn, from its spawn frame (#1531): the turn's LLM endpoint and key (its loopback
   * proxy and `spawn.turnToken`), its git credential helper. Merged last — over the base and the frame's session
   * settings — so nothing the main side sent replaces it; a key it maps to `undefined` is taken out (the node's own LLM
   * provider and credentials). Given the env so far (to extend PATH). A throw refuses the spawn.
   */
  readonly spawnEnv?: (
    frame: SpawnFrame,
    env: Readonly<Record<string, string>>,
    /** RN-9 (review K3) — a turn in a checkout: that folder, held open since it was checked (the file bridge's). */
    folderFd?: number,
  ) => Readonly<Record<string, string | undefined>>;
  /**
   * #1533 — the node profile: called with the spawn frame and the turn's folder (made, its real path) before the CLI
   * starts; resolves with what the CLI's arguments get after the frame's (the node's plugin copies, its project config
   * root). Frames that arrive meanwhile wait, in order. A rejection refuses the spawn. Without it, a frame that asks
   * for a profile is refused.
   */
  readonly materialize?: (
    frame: SpawnFrame,
    cwd: string,
    checkout?: string,
    /** RN-9 (review K2) — the card's folder held open since before the checkout's check: the uploads go through it. */
    cardFolderFd?: number,
  ) => Promise<readonly string[]>;
  /**
   * Asked when a spawn is ready: may its CLI start now? If not, nothing waits behind what was checked: once it may, all of
   * it is made ready again, from the folders on.
   */
  readonly mayStart?: () => boolean;
  /**
   * RN-9 (#1540, D6) — check a spawn's chosen checkout on this node's disk, at this spawn (never a check made earlier):
   * resolves with the checkout's path (its real path, which must be the path asked — no link on its way) or why not. A
   * rejection refuses the spawn too. The profile (`materialize`, its third argument) is made only after it, and the CLI
   * starts in the checkout only while it is still the folder checked (device, inode, real path). Without it, a frame
   * naming a checkout is refused.
   */
  readonly checkCheckout?: (checkout: { readonly root: string; readonly path: string }) => Promise<
    // Review P3-1 — with what the folder was when the check began (device, inode): the start is held to that one.
    // Review R3 R6 — and its `.git` folder's (`gitDev`, `gitIno`), held the same way when given.
    | {
        readonly path: string;
        readonly dev?: number;
        readonly ino?: number;
        readonly gitDev?: number;
        readonly gitIno?: number;
      }
    | { readonly problem: string }
  >;
  /** This node's executable for a Claude Code version, or undefined when it has none. */
  readonly resolveCli: (cliVersion: string) => string | undefined;
  /** SIGTERM → SIGKILL grace for a CLI tree whose channel is lost (ms). Default {@link DEFAULT_KILL_GRACE_MS}. */
  readonly killGraceMs?: number;
  /** The longest the cleanup after the CLI's exit may take (ms). Default {@link DEFAULT_CLEANUP_DEADLINE_MS}. */
  readonly cleanupDeadlineMs?: number;
  /** How often a running CLI's descendants are noted (ms). Default {@link DEFAULT_WATCH_MS}. */
  readonly watchMs?: number;
  /**
   * Where this node keeps its working folders. A spawn's folder is relative to it (#1533); the folder's real path must
   * lie below it, and a missing one is made there (0700) before the CLI starts. Outside it — or reached through a link
   * out of it — a folder is refused. Without a root, only an existing absolute folder is taken.
   */
  readonly workRoot?: string;
  /** The live members of a session (default: the OS's own session ids — see `sessionMembers`). Tests replace it. */
  readonly listSession?: (sid: number) => Promise<number[]>;
  /** The process list with start times (default `processTableAsync`). Tests replace it. */
  readonly listProcesses?: () => Promise<ProcessRow[]>;
  /** Same-user processes holding the turn marker, started since `since` (default `markedProcesses`). Tests replace it. */
  readonly findMarked?: (name: string, value: string, since: number) => Promise<number[]>;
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
  /**
   * The CLI process exists (its binary may not run yet). `marker` and `since` name the turn the way the turn-end
   * judgment does (`turn-end.ts`): whoever records the process can end the turn later by the same rule.
   */
  | {
      readonly type: 'spawned';
      readonly pid: number;
      readonly turnId: string;
      readonly cwd: string;
      readonly marker: string;
      readonly since: number;
      /**
       * The CLI's descendants seen so far (pid → start time), kept up to date while it runs. One that leads a session of
       * its own and does not hold the marker is found by nothing else (`turn-end.ts` {@link TurnIdentity}).
       */
      readonly noted: ReadonlyMap<number, string>;
      /** The look under way that may still add to `noted`, its end; none once the CLI has exited and that one is over. */
      readonly looking: () => Promise<void> | undefined;
    }
  | { readonly type: 'refused'; readonly turnId?: string; readonly reason: string }
  /**
   * RN-6 (#1537) — the CLI has exited and the cleanup of its session starts now, before its first signal: whoever holds
   * a process of the turn stopped continues it first (a stopped process does not act on SIGTERM; it would only meet
   * the SIGKILL after the grace).
   */
  | { readonly type: 'cleanup-starting'; readonly pid: number }
  /** A look saw more of the CLI's descendants (`noted`): while it runs, or one under way at its exit, before the first signal. */
  | { readonly type: 'noted'; readonly pid: number }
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
 * Why this node cannot see its processes, their sessions and environments, or undefined when it can: `ps` on PATH and
 * its listing run and parsed (#1545 b), then the reads themselves run on this process (Apple's `/usr/bin/perl` on macOS, `/proc` on Linux — see
 * `processInspectionProblem`).
 */
function processAccessProblem(perl: string): string | undefined {
  if (!onPath('ps')) return 'ps is not on PATH';
  // #1545 (b) — the very listing the cleanup takes must run and parse, not only a `ps` be found.
  return processListingProblem() ?? processInspectionProblem(perl);
}

function isWithin(root: string, target: string): boolean {
  return target === root || isBelow(root, target);
}

function isBelow(root: string, target: string): boolean {
  return target !== root && target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * The working folder, ready to use — its real path — or why not. With a work root, `cwd` is relative to it (an absolute
 * one is taken as written): the folder must lie below the root as written and, once links are followed, as it really
 * is; a missing one is made there (its nearest existing ancestor checked first). #1533 (carried from #1545 b): an
 * EXISTING folder is held to the root too — before, only a missing one was. Without a root, only an existing absolute
 * folder is taken, by its real path.
 */
function prepareWorkingDirectory(
  cwd: string,
  workRoot: string | undefined,
): { problem: string } | { path: string; created: boolean } {
  if (!cwd) return { problem: 'working directory "" is not a folder' };
  if (!workRoot) {
    if (!path.isAbsolute(cwd))
      return { problem: `working directory ${JSON.stringify(cwd)} is relative, and this node has no work root` };
    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return { problem: `working directory ${cwd} does not exist on this node` };
    }
    if (!stat.isDirectory()) return { problem: `working directory ${cwd} is not a directory` };
    // Its real path, as with a work root: the folder checks after the profile compare real paths (bot review of #1553).
    try {
      return { path: fs.realpathSync(cwd), created: false };
    } catch {
      return { problem: `working directory ${cwd} could not be resolved on this node` };
    }
  }
  if (!path.isAbsolute(cwd) && !isNodeRelativePath(cwd))
    return { problem: `working directory ${JSON.stringify(cwd)} does not stay inside this node's work root` };
  let root: string;
  try {
    root = fs.realpathSync(workRoot);
  } catch {
    return { problem: `working directory ${cwd}: this node's work root is missing` };
  }
  const target = path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(root, cwd);
  // Strictly below the root, as written: the root itself is every card's folder, not one card's.
  if (!isBelow(path.resolve(workRoot), target) && !isBelow(root, target)) {
    return { problem: `working directory ${cwd} is outside this node's work root` };
  }
  if (fs.existsSync(target)) {
    let real: string;
    try {
      real = fs.realpathSync(target);
    } catch {
      return { problem: `working directory ${cwd} could not be resolved on this node` };
    }
    if (!isBelow(root, real)) return { problem: `working directory ${cwd} leads out of this node's work root` };
    if (!fs.statSync(real).isDirectory()) return { problem: `working directory ${cwd} is not a directory` };
    return { path: real, created: false };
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
    return { path: fs.realpathSync(target), created: true };
  } catch (error) {
    return { problem: `working directory ${cwd} could not be made: ${(error as Error).message}` };
  }
}

/**
 * The checked folder, by what it is (device, inode) — not its path: a folder swapped at that path after the check (for a
 * link, or for another folder) is not the same one (bot review of #1553).
 */
function folderIdentity(real: string): { dev: number; ino: number } | undefined {
  try {
    const stat = fs.lstatSync(real);
    return stat.isDirectory() ? { dev: stat.dev, ino: stat.ino } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `real` still names the folder `identity` was taken of: a real folder there, the same one, reached as is. */
function stillTheFolder(real: string, identity: { dev: number; ino: number } | undefined): boolean {
  if (!identity) return false;
  const now = folderIdentity(real);
  if (!now || now.dev !== identity.dev || now.ino !== identity.ino) return false;
  try {
    return fs.realpathSync(real) === real;
  } catch {
    return false;
  }
}

/**
 * RN-9 (review K2 · K3) — `real` opened as a folder (no link followed) and held, only when it is the folder `identity`
 * names (device, inode); else undefined.
 */
function openHeldFolder(real: string, identity: { dev: number; ino: number } | undefined): number | undefined {
  if (!identity) return undefined;
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino) return fd;
  } catch {
    // Not readable: not held.
  }
  closeQuietly(fd);
  return undefined;
}

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed.
  }
}

/**
 * RN-9 (review K3) — run the CLI in the folder held open as fd 3: change into that folder (`fchdir` — wherever its path
 * points by now), close the descriptor, become the CLI. Each failure is its own exit code (nothing started).
 */
const ENTER_HELD_FOLDER_AND_EXEC = `open(my $d, '<&=', 3) or do { print STDERR "the checkout folder could not be taken\\n"; exit 126 };
chdir($d) or do { print STDERR "the checkout folder could not be entered\\n"; exit 126 };
close($d);
exec { $ARGV[0] } @ARGV;
print STDERR "the CLI could not be started\\n";
exit 127;`;

/** Serve one CLI process over `channel`. The channel's first frame must be `spawn`. */
export function serveProcessChannel(channel: FrameChannel, config: NodeExecutorConfig): void {
  const killGraceMs = config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const cleanupDeadlineMs = config.cleanupDeadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS;
  let started = false;
  /** #1533 — the profile is being made: frames wait in {@link held} until the CLI starts. */
  let preparing = false;
  /**
   * The spawn was refused, or its connection is gone: nothing starts any more. Not the same as closed: the exit of a
   * mirrored turn, and the close after it, wait for its seal, and the profile can be ready before that.
   */
  let refused = false;
  const over = () => refused || channel.isClosed;
  const held: Frame[] = [];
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
      // RN-10b (G9) — while a resumable turn link waits for its connection, its backlog is a replay buffer with caps and
      // a window of its own, not a peer that does not read.
      if ((channel.bufferedAmount ?? 0) > backlogHard && channel.waiting !== true) {
        // A peer that does not read: stop queueing now, end the turn, and let the main side fail it on the close.
        overCap = true;
        channel.close(`send backlog over the hard cap of ${backlogHard} bytes`);
        signalTree('SIGKILL');
        return;
      }
      channel.send({ type, data: toWireData(chunk.subarray(at, at + MAX_FRAME_DATA_BYTES)) });
    }
  };

  /** `detail` (review C3b): the node's own reason, for its log only — `reason` is what the main side is sent. */
  const refuse = (reason: string, turnId?: string, detail?: string) => {
    if (refused) return;
    refused = true;
    channel.send({ type: 'error', message: reason });
    // Nothing ran: nothing can be left behind.
    channel.send({ type: 'exit', code: null, signal: null, cleared: true });
    emit({ type: 'refused', turnId, reason: detail ?? reason });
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
    let more = false;
    for (const descendant of descendantPids(pid, rows)) {
      const row = rows.find((r) => r.pid === descendant);
      if (!row || noted.get(descendant) === row.started) continue;
      noted.set(descendant, row.started);
      more = true;
    }
    if (more) emit({ type: 'noted', pid });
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
    config.findMarked ??
    ((name: string, value: string, since: number) => markedProcesses(name, value, { since, perl }));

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
   * After the CLI exits: end everything of the turn and confirm that nothing of it is left — the judgment the node
   * agent's recovery uses too (`turn-end.ts`, RN-1's rule): a loop of scans, each reading the whole set again;
   * whatever a scan finds — first or late, a replacement included — becomes a target (pid and start time) that gets
   * SIGTERM, then SIGKILL after the grace (at least `killGraceMs`, and at least MIN_CONFIRMATION_SCANS scans at the
   * speed measured), each signal only to a target that is still the same process (pid and start time), read again
   * right before it, or — when that read fails, or its start time was never read — that this scan found; a target
   * nothing vouches for gets no signal of its own: it stays, and the exit says `cleared: false`. True once
   * MIN_CONFIRMATION_SCANS complete scans in a row find nothing and no target is left. False at the cleanup deadline
   * (what is still found then gets SIGKILL) or when a lookup fails: what the other lookups found and the CLI's process
   * group still get SIGTERM, the grace and SIGKILL first.
   */
  const endSession = async (): Promise<boolean> => {
    if (pid === undefined) return true;
    const sid = pid;
    const deadline = Date.now() + cleanupDeadlineMs;
    // A descendant list taken while the CLI ran may still be on its way: what it finds is part of the set.
    await noting;
    try {
      const end = await endTurnProcesses(
        { sid, marker, since: cliStartedAt, noted },
        {
          listSession,
          listProcesses,
          findMarked,
          signal: signalPids,
          signalGroup: (signal) => signalGroup(sid, signal),
        },
        {
          killGraceMs,
          deadlineMs: Math.max(0, deadline - Date.now()),
          onBlind: (reason) => emit({ type: 'cleanup-blind', pid: sid, reason }),
        },
      );
      return end === 'none' || end === 'ended';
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

  /** The card's folder at the first try: what was written there, and the turn's mirror, stay with that one. */
  let home: { readonly path: string; readonly identity: ReturnType<typeof folderIdentity> } | undefined;
  /** {@link NodeExecutorConfig.mayStart} said no: from the start, once it says yes. What comes meanwhile waits; a kill ends it. */
  const again = (frame: SpawnFrame) => {
    if (over()) return;
    preparing = config.mayStart?.() === false;
    if (preparing) setTimeout(() => guarded(() => again(frame)), 50);
    else start(frame);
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
    // RN-9 — with a chosen checkout the card's own folder is `checkout.cardFolder` (its uploads); the CLI's is `cwd`.
    const folder = prepareWorkingDirectory(frame.checkout ? frame.checkout.cardFolder : frame.cwd, config.workRoot);
    if ('problem' in folder) return refuse(folder.problem, frame.turnId);
    home ??= { path: folder.path, identity: folderIdentity(folder.path) };
    const { identity } = home;
    if (folder.path !== home.path || !stillTheFolder(folder.path, identity)) {
      held.length = 0;
      return refuse('the folder of this turn changed while it was made ready', frame.turnId);
    }
    if (folder.created) emit({ type: 'created-cwd', turnId: frame.turnId, cwd: folder.path });
    if (frame.checkout !== undefined) return startInCheckout(frame, frame.checkout, executable, folder.path);
    // From here on the frame names the folder as it is on this node.
    const placed: SpawnFrame = { ...frame, cwd: folder.path };
    const materialize = config.materialize;
    if (!materialize) {
      if (frame.profile !== undefined)
        return refuse('this node cannot make the turn profile the main side asked for', frame.turnId);
      return launch(placed, executable, []);
    }
    // The profile first (#1533): what arrives meanwhile waits, and a failure refuses the spawn. The folder checked above
    // must still be that folder when the CLI starts (bot review of #1553): the profile is made asynchronously, and a
    // folder swapped meanwhile — for a link out, or another folder — is not the one the checks were about.
    preparing = true;
    materialize(frame, folder.path).then(
      (extra) =>
        guarded(() => {
          preparing = false;
          if (over()) return;
          if (config.mayStart?.() === false) return again(frame);
          if (!stillTheFolder(folder.path, identity)) {
            held.length = 0;
            refuse(`working directory ${frame.cwd} changed while the turn's profile was made`, frame.turnId);
            return;
          }
          launch(placed, executable, extra);
          for (const next of held.splice(0)) deliver(next);
        }),
      (error: Error) => {
        preparing = false;
        if (config.mayStart?.() === false) return again(frame); // It asked over a connection that was away.
        held.length = 0;
        if (over()) return;
        refuse(`this node could not make the turn's profile: ${error?.message ?? String(error)}`, frame.turnId);
      },
    );
  };

  /**
   * RN-9 (#1540, D6) — a spawn in the card's chosen checkout: this node checks it first (`checkCheckout`, at this spawn),
   * then makes the profile (into the card's folder — its uploads — with the checkout named), then starts the CLI in the
   * checkout — only while both folders are still the ones checked (a folder swapped for a link, or for another folder,
   * meanwhile is not). What arrives meanwhile waits; any failure refuses the spawn, nothing started.
   */
  const startInCheckout = (frame: SpawnFrame, spawnCheckout: SpawnCheckout, executable: string, cardFolder: string) => {
    const checkout = { root: spawnCheckout.root, path: frame.cwd };
    // Review R3 R1 — the profile is what holds a checkout turn to its rules (the git writes denied, the program folders
    // kept off): without one, or without a way to make one here, nothing is checked or started.
    if (frame.profile === undefined || !config.materialize) {
      return refuse(
        `a spawn in a chosen checkout (${checkout.path}) needs its turn profile, ${
          frame.profile === undefined ? 'and this one names none' : 'and this node cannot make one'
        }`,
        frame.turnId,
      );
    }
    const check = config.checkCheckout;
    if (!check) {
      return refuse(
        `this node cannot work in a chosen checkout (${checkout.path}) — its agent is older than that`,
        frame.turnId,
      );
    }
    const cardIdentity = folderIdentity(cardFolder);
    // Review K2 — the card's folder held open from before the (asynchronous) check: the uploads go through this very
    // folder, and a path swapped meanwhile is refused below — it never receives one.
    let cardFd: number | undefined = openHeldFolder(cardFolder, cardIdentity);
    if (cardFd === undefined)
      return refuse(`working directory ${spawnCheckout.cardFolder} could not be held open`, frame.turnId);
    /** Review K3 — the checkout that passed the check, held open: the CLI starts in it and the file bridge reads it. */
    let checkoutFd: number | undefined;
    const release = () => {
      closeQuietly(cardFd);
      cardFd = undefined;
      closeQuietly(checkoutFd);
      checkoutFd = undefined;
    };
    preparing = true;
    const fail = (problem: string, detail?: string) => {
      release();
      preparing = false;
      held.length = 0;
      if (over()) return;
      refuse(problem, frame.turnId, detail);
    };
    let checked: ReturnType<NonNullable<NodeExecutorConfig['checkCheckout']>>;
    try {
      checked = check(checkout);
    } catch (error) {
      checked = Promise.reject(error);
    }
    checked.then(
      (answer) =>
        guarded(() => {
          if (over()) {
            release();
            preparing = false;
            return;
          }
          // Review C3b — the check's words can quote git (a config key with URL userinfo): a fixed reason is sent.
          if ('problem' in answer) return fail(CHECKOUT_REFUSED_REASON, `checkout ${checkout.path}: ${answer.problem}`);
          // Review K2 — the card's folder must still be the one held open: a folder put at its path during the check
          // gets nothing.
          if (!stillTheFolder(cardFolder, cardIdentity)) {
            return fail(`working directory ${spawnCheckout.cardFolder} changed while the checkout was checked`);
          }
          // The checkout as the check left it — a real folder at its own real path, the one asked: what the CLI's start
          // is held to.
          // Review P3-1 — the check's own witness (taken before its git probe) when it gives one.
          const identity =
            answer.path !== checkout.path
              ? undefined
              : answer.dev !== undefined && answer.ino !== undefined
                ? { dev: answer.dev, ino: answer.ino }
                : folderIdentity(answer.path);
          if (!stillTheFolder(checkout.path, identity)) {
            return fail(`checkout ${checkout.path} is not the folder this node checked`);
          }
          // Review R3 R6 — its `.git` as the check saw it (when the check names it): another one put there is refused.
          const dotGit = path.join(checkout.path, '.git');
          const gitIdentity =
            answer.gitDev !== undefined && answer.gitIno !== undefined
              ? { dev: answer.gitDev, ino: answer.gitIno }
              : undefined;
          const sameGit = () => gitIdentity === undefined || stillTheFolder(dotGit, gitIdentity);
          if (!sameGit()) return fail(`checkout ${checkout.path}: its .git is not the folder this node checked`);
          checkoutFd = openHeldFolder(checkout.path, identity);
          if (checkoutFd === undefined) return fail(`checkout ${checkout.path} could not be held open`);
          const materialize = config.materialize;
          let profile: Promise<readonly string[]>;
          if (materialize) profile = materialize(frame, cardFolder, checkout.path, cardFd);
          else profile = Promise.reject(new Error('this node cannot make the turn profile the main side asked for'));
          profile.then(
            (extra) =>
              guarded(() => {
                preparing = false;
                closeQuietly(cardFd);
                cardFd = undefined;
                if (over()) {
                  release();
                  return;
                }
                if (config.mayStart?.() === false) {
                  release();
                  return again(frame);
                }
                if (!stillTheFolder(cardFolder, cardIdentity)) {
                  release();
                  held.length = 0;
                  refuse(
                    `working directory ${spawnCheckout.cardFolder} changed while the turn's profile was made`,
                    frame.turnId,
                  );
                  return;
                }
                if (!stillTheFolder(checkout.path, identity)) {
                  release();
                  held.length = 0;
                  refuse(`checkout ${checkout.path} changed while the turn's profile was made`, frame.turnId);
                  return;
                }
                if (!sameGit()) {
                  release();
                  held.length = 0;
                  refuse(`checkout ${checkout.path}: its .git changed while the turn's profile was made`, frame.turnId);
                  return;
                }
                // Review K3 — the CLI starts in the held folder itself (`fchdir`), not in whatever the path names by
                // then; the child keeps its own copy of the descriptor only until it is inside.
                try {
                  launch({ ...frame, cwd: checkout.path }, executable, extra, checkoutFd);
                } finally {
                  release();
                }
                for (const next of held.splice(0)) deliver(next);
              }),
            (error: Error) => {
              if (config.mayStart?.() !== false)
                return fail(`this node could not make the turn's profile: ${error?.message ?? String(error)}`);
              release();
              again(frame);
            },
          );
        }),
      (error: Error) =>
        fail(
          CHECKOUT_REFUSED_REASON,
          `this node could not check the checkout ${checkout.path}: ${error?.message ?? String(error)}`,
        ),
    );
  };

  const launch = (frame: SpawnFrame, executable: string, extraArgs: readonly string[], folderFd?: number) => {
    const settled = { ...config.baseEnv, ...dropForbiddenEnv(frame.env) };
    let turnEnv: Readonly<Record<string, string | undefined>> = {};
    try {
      turnEnv = config.spawnEnv?.(frame, settled, folderFd) ?? {};
    } catch (error) {
      return refuse(`this node could not prepare the turn: ${(error as Error).message}`, frame.turnId);
    }
    marker = randomBytes(16).toString('hex');
    cliStartedAt = Date.now();
    const env: Record<string, string> = { ...settled };
    for (const [key, value] of Object.entries(turnEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    env[TURN_MARKER_ENV] = marker;
    let proc: ChildProcess;
    try {
      proc =
        folderFd === undefined
          ? spawn(executable, [...frame.args, ...extraArgs], {
              cwd: frame.cwd,
              env,
              stdio: ['pipe', 'pipe', 'pipe'],
              // A process group of its own: the tree can be signalled as a whole, and leftovers found after the exit.
              detached: true,
              windowsHide: true,
            })
          : // RN-9 (review K3) — a turn in a checkout: perl takes the held folder as fd 3, changes into it (`fchdir`),
            // closes it and becomes the CLI (`exec` — the same process: its pid, group and start time are the CLI's).
            // `--`: nothing after it is read as one of perl's own switches.
            spawn(perl, ['-e', ENTER_HELD_FOLDER_AND_EXEC, '--', executable, ...frame.args, ...extraArgs], {
              cwd: '/',
              env,
              stdio: ['pipe', 'pipe', 'pipe', folderFd],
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
    emit({
      type: 'spawned',
      pid,
      turnId: frame.turnId,
      cwd: frame.cwd,
      marker,
      since: cliStartedAt,
      noted,
      looking: () => noting,
    });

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
      let since = Date.now();
      backlogPoll = setInterval(() => {
        if (exited || exitSent) {
          clearInterval(backlogPoll);
          return;
        }
        // RN-10b (G9) — the time a resumable link waits for its connection is the window's, not this deadline's.
        if (channel.waiting === true) since = Date.now();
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
      // RN-6 — what the turn paused is continued before the cleanup's first signal (the listener acts synchronously).
      if (pid !== undefined) emit({ type: 'cleanup-starting', pid });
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
    if (refused) return; // What comes until the connection closes has nobody to go to.
    if (preparing) {
      // The CLI is not started yet (its profile is being made): a kill ends the turn now; anything else waits.
      if (frame.type === 'kill') {
        held.length = 0;
        refuse('the main side ended the turn before its CLI started');
        return;
      }
      if (held.length >= MAX_HELD_FRAMES) {
        held.length = 0;
        refuse('too much input arrived before the CLI could start');
        return;
      }
      held.push(frame);
      return;
    }
    deliver(frame);
  };

  const deliver = (frame: Frame) => {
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

  /** Nothing one channel sends may take the node agent (and every other channel's CLI) down: this one fails. */
  const guarded = (step: () => void) => {
    try {
      step();
    } catch (error) {
      channel.send({ type: 'error', message: `node executor failed: ${(error as Error).message}` });
      if (pid === undefined) channel.send({ type: 'exit', code: null, signal: null, cleared: true });
      channel.close('executor error');
    }
  };
  channel.onFrame((frame: Frame) => guarded(() => onFrame(frame)));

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
