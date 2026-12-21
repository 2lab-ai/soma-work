/**
 * RN-6 (#1537, ADR 0003 · 0004, .prd/42 §3 `rpc`) — a turn's processes on this node: its CLI's tree, as the main host's
 * dashboard shows a main card's, and a pause or resume of one process of it.
 *
 * - The tree is sampled with the main host's own sampler (`@soma/common/process-sampler` — the same `ps` walk, CPU from
 *   cumulative CPU time, orphans remembered by pid and start time), one sampler per turn: its roots are this turn's CLI
 *   only, so a card's tree never holds another card's process. The CLI counts as the root only while it is the process
 *   that was recorded (RN-1's identity: its pid and start time).
 * - A pause (`SIGSTOP`) or resume (`SIGCONT`) names a pid and the start time the tab showed. It is signalled only when
 *   a sample taken now has that pid in this turn's tree with that start time, and RN-1's identity read right before the
 *   signal still says it is that process — a pid of another card, a start time that does not match, a pid reused in
 *   between: no signal at all.
 * - What the turn paused is continued when the turn ends (`release` — a kill from the main side, its connection's end,
 *   its CLI's exit before the cleanup's first signal, the agent stopping): a stopped process would not hear the SIGTERM
 *   that ends it, and nothing else would continue it. No pause is taken after that. A pause is dropped only when its
 *   process is confirmed gone or its pid is another program's now; an identity that cannot be read (`ps` failing) or a
 *   SIGCONT the OS refused keeps it, tried again on the next release and on a short bounded timer (ADR 0003: what
 *   cannot be read is not gone).
 *
 * The node answers facts and does what it is asked about its own turn's processes; who may ask is the main side's
 * judgment (the owner, or an admin — the dashboard's rule).
 */

import { execFileSync } from 'node:child_process';
import { createCwdReader, type ReadCwds } from '@soma/common/process-sampler/cwd-reader';
import { createNodeCapacityReader } from '@soma/common/process-sampler/node-capacity';
import { readLinuxCpuSeconds, runPs, runReadOnly } from '@soma/common/process-sampler/read-only';
import {
  decodeProcessControlCall,
  encodeProcessControlAnswer,
  encodeTurnProcessSnapshot,
  type ProcessControlCall,
  ProcessRpcError,
  type TurnProcessSnapshot,
} from '@soma/common/process-sampler/rpc';
import { type ReadCpuSeconds, type RunPs, TreeSampler } from '@soma/common/process-sampler/tree-sampler';
import type { NodeCapacity, ProcessControlResult, ProcessState } from '@soma/common/process-sampler/types';
import { isProcessAlive } from '@soma/remote-node/process-tree';
import { isSameProcess } from './cli-processes';

/**
 * What an identity read says of a pid and a start time: the same process; another program has the pid now; no process
 * has it (confirmed); or the read failed (`unknown` — not a process gone).
 */
export type ProcessIdentity = 'same' | 'other' | 'gone' | 'unknown';

/** The release is tried again this often while a pause is still owed (ms), at most this many times. */
const RELEASE_RETRY_MS = 500;
const RELEASE_RETRIES = 6;

/** How long the turn-end identity read may take (ms): it runs right before the cleanup's first signal. */
const IDENTITY_READ_TIMEOUT_MS = 300;

/** Runs `ps` with these arguments, synchronously, given up (thrown) after `timeoutMs`. */
export type RunPsSync = (args: readonly string[], timeoutMs: number) => string;

const runPsSync: RunPsSync = (args, timeoutMs) =>
  execFileSync('ps', [...args], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });

/**
 * This node's identity read for many pids at once (ADR 0003: one `ps`, bounded): each pid's start time against the one
 * recorded — `same`, `other` (another program has the pid now), `gone` (not listed by a `ps` that answered), or
 * `unknown` for every pid when `ps` failed or timed out (not a process gone).
 */
export function readProcessIdentities(
  wanted: ReadonlyMap<number, string>,
  run: RunPsSync = runPsSync,
  timeoutMs = IDENTITY_READ_TIMEOUT_MS,
): Map<number, ProcessIdentity> {
  const out = new Map<number, ProcessIdentity>();
  if (wanted.size === 0) return out;
  let text: string;
  try {
    text = run(['-o', 'pid=,lstart=', '-p', [...wanted.keys()].join(',')], timeoutMs);
  } catch (error) {
    const failed = error as { status?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown };
    // `ps` exits 1, saying nothing on stderr, when a listed pid is gone (macOS: when none is left); what it printed for
    // the others stands. A complaint on stderr, a timeout or any other failure: nothing is known.
    const quiet = failed?.stderr === undefined || String(failed.stderr).trim() === '';
    if (failed?.status === 1 && !failed.signal && quiet && typeof failed.stdout === 'string') text = failed.stdout;
    else {
      for (const pid of wanted.keys()) out.set(pid, 'unknown');
      return out;
    }
  }
  const started = new Map<number, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m) started.set(Number(m[1]), m[2].replace(/\s+/g, ' '));
  }
  for (const [pid, startedAt] of wanted) {
    const now = started.get(pid);
    out.set(pid, now === undefined ? 'gone' : now === startedAt ? 'same' : 'other');
  }
  return out;
}

/** The turn's CLI as recorded when it started: with the pid, its start time names it (RN-1). */
export interface TurnCli {
  readonly pid: number;
  readonly startedAt: string;
}

export interface TurnProcessDeps {
  readonly nodeId: string;
  readonly runPs: RunPs;
  /** The node's capacity (cores, memory, CPU in use) — one reader for the agent: its CPU is the change since the last read. */
  readonly readCapacity: () => Promise<NodeCapacity>;
  readonly readCpuSeconds?: ReadCpuSeconds;
  readonly readCwds?: ReadCwds;
  readonly platform?: string;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** RN-1's identity rule: the pid runs and is the process that started at `startedAt` (`cli-processes.ts`). */
  readonly isSameProcess?: (pid: number, startedAt: string) => boolean;
  readonly isProcessAlive?: (pid: number) => boolean;
  /**
   * The identity read a pause is kept or dropped by, for all the pids it asks about at once (default
   * {@link readProcessIdentities} — one bounded `ps`; with `isSameProcess` given, each read from it and `isProcessAlive`).
   */
  readonly readIdentities?: (wanted: ReadonlyMap<number, string>) => Map<number, ProcessIdentity>;
  readonly releaseRetryMs?: number;
  readonly releaseRetries?: number;
  readonly now?: () => number;
}

/** The read-only programs and the capacity reader of this node, made once per agent. */
export function nodeTurnProcessDeps(nodeId: string): TurnProcessDeps {
  const platform = process.platform;
  return {
    nodeId,
    platform,
    runPs,
    readCapacity: createNodeCapacityReader({ nodeId, platform, run: runReadOnly }),
    ...(platform === 'linux' ? { readCpuSeconds: readLinuxCpuSeconds } : {}),
    readCwds: createCwdReader(platform, runReadOnly),
  };
}

export interface TurnProcessHost {
  /** The turn's CLI tree now (joins a sample already running). */
  sample(): Promise<TurnProcessSnapshot>;
  /** Pause or resume one process of the turn's tree — see the module comment for when it is signalled. */
  control(call: ProcessControlCall): Promise<ProcessControlResult>;
  /**
   * The turn is ending: continue what it paused (the same processes only), and take no pause after. Idempotent; a
   * pause whose identity could not be read, or whose SIGCONT failed, stays owed and is tried again.
   */
  release(): void;
  /** The main side's `rpc` call (`processes` · `process-control`) answered in the wire's shape; throws on a bad call. */
  answer(method: string, params: Readonly<Record<string, string>>): Promise<Record<string, string>>;
}

export function createTurnProcessHost(
  sessionKey: string,
  cli: () => TurnCli | undefined,
  deps: TurnProcessDeps,
): TurnProcessHost {
  const now = deps.now ?? Date.now;
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const same = deps.isSameProcess ?? isSameProcess;
  const alive = deps.isProcessAlive ?? isProcessAlive;
  const identities =
    deps.readIdentities ??
    (deps.isSameProcess
      ? (wanted: ReadonlyMap<number, string>) =>
          new Map(
            [...wanted].map(([pid, startedAt]): [number, ProcessIdentity] => [
              pid,
              same(pid, startedAt) ? 'same' : alive(pid) ? 'other' : 'gone',
            ]),
          )
      : (wanted: ReadonlyMap<number, string>) => readProcessIdentities(wanted));
  const platform = deps.platform ?? process.platform;
  const newSampler = () => new TreeSampler(deps.runPs, now, deps.readCpuSeconds, deps.readCwds);
  let sampler = newSampler();
  let inFlight: Promise<TurnProcessSnapshot> | null = null;
  /** pid → the start time it had when this turn paused it. */
  const paused = new Map<number, string>();
  let ended = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retriesLeft = deps.releaseRetries ?? RELEASE_RETRIES;

  const takeSample = async (): Promise<TurnProcessSnapshot> => {
    const root = cli();
    // The CLI is the root only while its pid still names it: after its exit the pid may be another program's.
    const roots = root && same(root.pid, root.startedAt) ? [{ pid: root.pid, sessionKey }] : [];
    const [tree, node] = await Promise.all([sampler.sample(roots, deps.nodeId), deps.readCapacity()]);
    let session = tree.sessions.find((s) => s.sessionKey === sessionKey) ?? null;
    const rootRow = session?.processes.find((p) => p.role === 'root');
    if (root && rootRow && rootRow.startToken !== root.startedAt) {
      // The pid went to another program between the identity read and the sample: nothing of this tree is the
      // turn's, and nothing of it is remembered.
      sampler = newSampler();
      session = null;
    }
    if (session) forgetGone(session.processes);
    return { node, sampledAt: now(), session };
  };

  const sample = (): Promise<TurnProcessSnapshot> => {
    if (!inFlight) {
      inFlight = takeSample().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };

  /** A pause whose process is gone (not in the tree, and confirmed gone or another program now) is dropped. */
  const forgetGone = (processes: readonly { pid: number; startToken: string }[]) => {
    const missing = new Map(
      [...paused].filter(([pid, startToken]) => !processes.some((p) => p.pid === pid && p.startToken === startToken)),
    );
    if (missing.size === 0) return;
    for (const [pid, who] of identities(missing)) if (who === 'gone' || who === 'other') paused.delete(pid);
  };

  /** RN-10b (H2) — the caller gave up by now (its deadline, in this node's clock): nothing may be signalled for it. */
  const expired = (call: ProcessControlCall) => call.deadline !== undefined && now() > call.deadline;
  const control = async (call: ProcessControlCall): Promise<ProcessControlResult> => {
    if (expired(call)) return { ok: false, reason: 'expired' };
    if (platform === 'win32') return { ok: false, reason: 'unsupported' };
    if (call.action === 'pause' && ended) return { ok: false, reason: 'not-found' };
    const before = await sample();
    // The turn may have ended while it sampled: its release already ran, so a pause now would never be undone.
    if (call.action === 'pause' && ended) return { ok: false, reason: 'not-found' };
    const proc = before.session?.processes.find((p) => p.pid === call.pid);
    if (!proc) return { ok: false, reason: 'not-found' };
    if (proc.startToken !== call.startToken) return { ok: false, reason: 'stale' };
    // RN-1's identity, read right before the signal (synchronous: nothing runs between it and the signal).
    if (!same(call.pid, call.startToken)) return { ok: false, reason: alive(call.pid) ? 'stale' : 'not-found' };
    // Again right before the signal: the sample took its time.
    if (expired(call)) return { ok: false, reason: 'expired' };
    try {
      kill(call.pid, call.action === 'pause' ? 'SIGSTOP' : 'SIGCONT');
    } catch (error) {
      return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === 'ESRCH' ? 'not-found' : 'denied' };
    }
    if (call.action === 'pause') paused.set(call.pid, call.startToken);
    else paused.delete(call.pid);
    // The signal was delivered: that is the result. Its state comes from a sample taken now when one can be.
    let state: ProcessState = call.action === 'pause' ? 'stopped' : 'sleeping';
    try {
      const after = await sample();
      const seen = after.session?.processes.find((p) => p.pid === call.pid && p.startToken === call.startToken);
      if (seen) state = seen.state;
    } catch {
      // The signal stands; the state is the one it gives.
    }
    return { ok: true, pid: call.pid, state };
  };

  const release = () => {
    ended = true;
    // Every pause's identity in one bounded read: this runs right before the cleanup's first signal.
    const read = paused.size > 0 ? identities(new Map(paused)) : new Map<number, ProcessIdentity>();
    for (const [pid] of paused) {
      const who = read.get(pid) ?? 'unknown';
      // Confirmed gone, or its pid is another program's now: nothing of the turn to continue.
      if (who === 'gone' || who === 'other') {
        paused.delete(pid);
        continue;
      }
      // Not known to be that process: no signal, and the pause stays owed.
      if (who === 'unknown') continue;
      try {
        kill(pid, 'SIGCONT');
        paused.delete(pid);
      } catch (error) {
        // Gone meanwhile: done. Refused (or any other failure): owed, tried again.
        if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') paused.delete(pid);
      }
    }
    if (paused.size === 0) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      return;
    }
    if (retryTimer || retriesLeft <= 0) return;
    retriesLeft -= 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      release();
    }, deps.releaseRetryMs ?? RELEASE_RETRY_MS);
    retryTimer.unref?.();
  };

  return {
    sample,
    control,
    release,
    async answer(method, params) {
      if (method === 'processes') {
        if (Object.keys(params).length > 0) throw new ProcessRpcError('processes takes no parameters');
        return encodeTurnProcessSnapshot(await sample());
      }
      if (method === 'process-control')
        return encodeProcessControlAnswer(await control(decodeProcessControlCall(params)));
      throw new ProcessRpcError(`${method} is not a process call`);
    },
  };
}
