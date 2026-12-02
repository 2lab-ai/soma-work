/**
 * The process monitor's own types: one process in depth (the detail view). The sample types — the node, its capacity,
 * each session's tree, a control's result — are the sampler's (`@soma/common/process-sampler/types`, RN-6 #1537: the
 * node agent reports the same snapshot) and re-exported here.
 */

import type { NodeId, ProcessSample, ProcessState } from '@soma/common/process-sampler/types';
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
