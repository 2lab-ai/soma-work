/**
 * The process monitor's own types: one process in depth (the detail view). The sample types — the node, its capacity,
 * each session's tree, a control's result — are the sampler's (`@soma/common/process-sampler/types`, RN-6 #1537: the
 * node agent reports the same snapshot) and re-exported here.
 */

import type {
  NodeCapacity,
  NodeId,
  NodeProcessSnapshot,
  ProcessSample,
  ProcessState,
} from '@soma/common/process-sampler/types';
import type { ProcessInspection } from './process-inspector';

export type * from '@soma/common/process-sampler/types';

/** A process next to the one in a detail view (its parent chain, its children), as the tree sampled it. */
export interface ProcessRelative {
  readonly pid: number;
  readonly startToken: string;
  readonly name: string;
  readonly role: ProcessSample['role'];
  readonly state: ProcessState;
  readonly cpuPercent: number;
  readonly rssBytes: number;
}

/**
 * One process in depth (the detail view): what the OS says of it ({@link ProcessInspection}) plus where it sits in its
 * session's tree. A snapshot — read once, never refreshed on a timer.
 */
export interface ProcessDetailSnapshot extends ProcessInspection {
  readonly sessionKey: string;
  readonly nodeId: NodeId;
  readonly name: string;
  /** The table's allow-list preview of the command (the full line is `commandLine`). */
  readonly command: string;
  readonly role: ProcessSample['role'];
  readonly depth: number;
  /** CPU in the sample the tree was checked against (percent of one core). */
  readonly cpuPercent: number;
  readonly sampledAt: number;
  /** From the session's Claude Code process down to this one's parent. */
  readonly ancestors: readonly ProcessRelative[];
  readonly children: readonly ProcessRelative[];
  /** This process and everything under it. */
  readonly subtree: { readonly processCount: number; readonly cpuPercent: number; readonly rssBytes: number };
}

export type ProcessInspectResult =
  | { readonly ok: true; readonly detail: ProcessDetailSnapshot }
  | {
      readonly ok: false;
      /**
       * As {@link ProcessControlResult}: `not-found`, `stale` (reused pid), `unsupported` (no inspector on this node);
       * `busy` — other detail reads are in line (try again shortly).
       */
      readonly reason: 'not-found' | 'stale' | 'unsupported' | 'busy';
    };

/**
 * #1555 — killing a process soma-work started (the main node view): `SIGTERM`, then `SIGKILL` for one still there
 * after a grace period. `gone` — it no longer runs (or runs no more as that process: its pid was reused).
 */
export type ProcessTerminateResult =
  | { readonly ok: true; readonly pid: number; readonly signal: 'SIGTERM' | 'SIGKILL'; readonly gone: boolean }
  | {
      readonly ok: false;
      /**
       * As {@link ProcessControlResult}, plus `root` — the live task's own Claude Code (its 중지 stops it) and
       * `zombie` — already exited, waiting for its parent to collect it (no signal reaches it).
       */
      readonly reason: 'not-found' | 'stale' | 'denied' | 'unsupported' | 'root' | 'zombie';
    };

/** #1555 — one process on the node view: a task's process, and whether it is a leftover. */
export interface NodeProcessRow extends ProcessSample {
  /**
   * The task's Claude Code is gone (ended, its card closed, or a restart came in between) and this process stayed;
   * or it fell off its tree while the task still runs (`role: 'orphan'`, or under one).
   */
  readonly leftover: boolean;
}

/** #1555 — one task's processes on the node view, with who asked for them. */
export interface NodeTaskGroup {
  readonly sessionKey: string;
  /** The card's title as last known ('' when never known — a stray from before soma-work kept records). */
  readonly title: string;
  /** Who the task belongs to — the session's owner, else the owner of the task folder the process runs in. */
  readonly ownerId: string;
  readonly ownerName: string;
  /** The task is still on the board (its session is alive in the daemon). */
  readonly live: boolean;
  /** Its Claude Code process is running now. */
  readonly rootAlive: boolean;
  /** Found by the folder scan, not by a task's tree (a leftover from before soma-work recorded leftovers). */
  readonly stray: boolean;
  readonly processCount: number;
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly leftoverCount: number;
  readonly leftoverCpuPercent: number;
  readonly leftoverRssBytes: number;
  /** Tree order, as the task's 프로세스 tab draws them. */
  readonly processes: readonly NodeProcessRow[];
}

/** #1555 — the node as the dashboard's main node view reads it: every process soma-work started, by task. */
export interface NodeProcessView {
  readonly node: NodeCapacity;
  readonly sampledAt: number;
  /** Busiest first. */
  readonly tasks: readonly NodeTaskGroup[];
  readonly totals: { readonly processCount: number; readonly cpuPercent: number; readonly rssBytes: number };
  readonly leftovers: { readonly processCount: number; readonly cpuPercent: number; readonly rssBytes: number };
  /** Claude Code one-shots with no task (titles, dispatch) — counted, never listed. */
  readonly unattributed: NodeProcessSnapshot['unattributed'];
}
