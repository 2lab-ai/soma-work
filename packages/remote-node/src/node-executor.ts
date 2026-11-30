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
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FrameChannel } from './channel';
import { type Frame, fromWireData, MAX_FRAME_DATA_BYTES, type SpawnFrame, toWireData } from './frames';
import {
  descendantPids,
  type ProcessRow,
  processTable,
  processTableAsync,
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
/** How long after the CLI's exit its pipes may stay open (a child holding them) before the exit is sent anyway (ms). */
const PIPE_CLOSE_WAIT_MS = 2_000;

export interface NodeExecutorConfig {
  /** The CLI's base environment on this node — the node's own settings, credentials and paths. */
  readonly baseEnv: Readonly<Record<string, string>>;
  /** This node's executable for a Claude Code version, or undefined when it has none. */
  readonly resolveCli: (cliVersion: string) => string | undefined;
  /** SIGTERM → SIGKILL grace for a CLI tree whose channel is lost (ms). Default {@link DEFAULT_KILL_GRACE_MS}. */
  readonly killGraceMs?: number;
  /** How often a running CLI's descendants are noted (ms). Default {@link DEFAULT_WATCH_MS}. */
  readonly watchMs?: number;
  /**
   * Where this node keeps its working folders. A missing working folder inside it is made (0700) before the CLI
   * starts; outside it — or reached through a link out of it — a missing one is refused. Without a root, a missing
   * folder is always refused.
   */
  readonly workRoot?: string;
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

/** Whether `ps` can be found on this node's PATH (cheap: no process is started). */
function canListProcesses(): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, 'ps'), fs.constants.X_OK);
      return true;
    } catch {
      // Not in this directory.
    }
  }
  return false;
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
  let started = false;
  let child: ChildProcess | undefined;
  let pid: number | undefined;
  let exited = false;
  let exitSent = false;

  const emit = (event: NodeExecutorEvent) => {
    try {
      config.onEvent?.(event);
    } catch {
      // Observability must not change what the executor does.
    }
  };

  const sendData = (type: 'stdout' | 'stderr', chunk: Buffer) => {
    for (let at = 0; at < chunk.length; at += MAX_FRAME_DATA_BYTES) {
      channel.send({ type, data: toWireData(chunk.subarray(at, at + MAX_FRAME_DATA_BYTES)) });
    }
  };

  const refuse = (reason: string, turnId?: string) => {
    channel.send({ type: 'error', message: reason });
    channel.send({ type: 'exit', code: null, signal: null });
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

  /** The same, in the background — for the regular watch and output, which must not stall the other channels. */
  let noting = false;
  const noteDescendantsSoon = () => {
    if (pid === undefined || exited || noting) return;
    noting = true;
    processTableAsync()
      .then((rows) => {
        // The list was taken while the CLI ran. If it has exited since, end at once what the list found under it.
        noteFrom(rows);
        if (exited) signalSurvivorsIn(rows, 'SIGKILL');
      })
      .catch((error: Error) => {
        if (pid !== undefined) emit({ type: 'cleanup-blind', pid, reason: error.message });
      })
      .finally(() => {
        noting = false;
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

  const sendExit = (code: number | null, signal: string | null) => {
    if (exitSent) return;
    exitSent = true;
    channel.send({ type: 'exit', code, signal });
    if (pid !== undefined) emit({ type: 'exited', pid, code, signal });
    channel.close('exited');
  };

  const start = (frame: SpawnFrame) => {
    // Without a process list, what a CLI starts outside its group could not be ended: take no work rather than leak it.
    if (!canListProcesses()) {
      return refuse(
        'this node cannot list its processes (no ps on its PATH), so it could not clean up after the CLI',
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

    const env = { ...config.baseEnv, ...dropForbiddenEnv(frame.env) };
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
      const now = Date.now();
      if (now - lastOutputNote >= (config.watchMs ?? DEFAULT_WATCH_MS)) {
        lastOutputNote = now;
        noteDescendantsSoon();
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => sendData('stderr', chunk));

    let closeWait: ReturnType<typeof setTimeout> | undefined;
    proc.once('exit', (code, signal) => {
      clearInterval(watch);
      exited = true;
      // Whatever the CLI left in its group, or started elsewhere and was noted, is an orphan now.
      if (pid !== undefined) signalGroup(pid, 'SIGKILL');
      if (noted.size > 0) {
        processTableAsync()
          .then((rows) => signalSurvivorsIn(rows, 'SIGKILL'))
          .catch((error: Error) => {
            if (pid !== undefined) emit({ type: 'cleanup-blind', pid, reason: error.message });
          });
      }
      // The CLI is gone, so what is still in the pipe is bounded: let it out even if the main side asked for a pause.
      proc.stdout?.resume();
      closeWait = setTimeout(() => {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        sendExit(code, signal);
      }, PIPE_CLOSE_WAIT_MS);
    });
    proc.once('close', (code, signal) => {
      if (closeWait) clearTimeout(closeWait);
      sendExit(code, signal);
    });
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
        if (frame.signal === 'SIGKILL') signalTree('SIGKILL');
        else {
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
        if (frame.state === 'pause') proc.stdout?.pause();
        else proc.stdout?.resume();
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
      if (pid === undefined) channel.send({ type: 'exit', code: null, signal: null });
      channel.close('executor error');
    }
  });

  channel.onClose((info) => {
    if (pid === undefined || exited) return;
    emit({ type: 'channel-lost', pid, reason: info.reason });
    signalTree('SIGTERM');
    setTimeout(() => {
      // Still running → the whole tree; already gone → only the noted descendants that still run as the same program.
      signalTree('SIGKILL');
    }, killGraceMs);
  });
}
