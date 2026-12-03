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
 *   its CLI's exit, the agent stopping): a stopped process would not hear the SIGTERM that ends it, and nothing else
 *   would continue it. No pause is taken after that.
 *
 * The node answers facts and does what it is asked about its own turn's processes; who may ask is the main side's
 * judgment (the owner, or an admin — the dashboard's rule).
 */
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
  /** The turn is ending: continue what it paused (the same processes only), and take no pause after. Idempotent. */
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
  const platform = deps.platform ?? process.platform;
  const newSampler = () => new TreeSampler(deps.runPs, now, deps.readCpuSeconds, deps.readCwds);
  let sampler = newSampler();
  let inFlight: Promise<TurnProcessSnapshot> | null = null;
  /** pid → the start time it had when this turn paused it. */
  const paused = new Map<number, string>();
  let ended = false;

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

  /** A pause whose process is gone (not in the tree and not the same process any more) is dropped. */
  const forgetGone = (processes: readonly { pid: number; startToken: string }[]) => {
    for (const [pid, startToken] of paused) {
      if (processes.some((p) => p.pid === pid && p.startToken === startToken)) continue;
      if (!same(pid, startToken)) paused.delete(pid);
    }
  };

  const control = async (call: ProcessControlCall): Promise<ProcessControlResult> => {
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
    for (const [pid, startToken] of paused) {
      // Only the process that was paused: a pid another program has now is left alone.
      if (same(pid, startToken)) {
        try {
          kill(pid, 'SIGCONT');
        } catch {
          // Gone meanwhile.
        }
      }
    }
    paused.clear();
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
