/**
 * RN-10a (#1675) — the main side of a node agent updating itself: when to offer a node the agent bundle this host serves
 * (control `update {version, sha256, size}`), and what became of it. The hub asks at every hello, every end of a node's
 * turn and every keep-alive round (`offer`), and passes the node's answers on (`answered`); this keeps one entry per node,
 * in memory (a restart of the main host starts over — the next hello offers again).
 *
 *   offered    only to an agent from `NODE_UPDATE_AGENT_VERSION` on (an older one ends its control connection on the
 *              frame — it keeps the install line), older than the served version (never a downgrade), and only while
 *              the node has no live turn; one offer at a time
 *   deferred   the node had a turn after all (one came while it fetched): offered again as soon as its last turn ends
 *              or at its next hello (review round 1 of #1678, F2); the keep-alive rounds alone wait — the wait doubles
 *              from {@link AgentUpdateTiming.deferRetryMs} up to {@link AgentUpdateTiming.deferMaxMs} (a node that
 *              defers for a turn this side cannot see is not asked every round)
 *   updating   checked and in place on the node; it restarts. Its next hello naming the version is `done`; one naming
 *              the old version is `failed (not-updated)` — refined by the node's own report (`boot-failed`) when it sends
 *              one after its rollback
 *   failed     a fixed code (the node's, or `no-answer` · `not-updated`): the version stays, and the next offer waits —
 *              doubling from {@link AgentUpdateTiming.retryInitialMs} up to {@link AgentUpdateTiming.retryMaxMs}
 *
 * A newer served version (a deploy) starts over with no wait. Every step is an audit line `node.update`.
 */
import {
  agentAtLeast,
  NODE_UPDATE_AGENT_VERSION,
  type UpdateDeferredFrame,
  type UpdateFailedFrame,
  type UpdateFrame,
  type UpdatingFrame,
} from '@soma/remote-node/control-frames';
import { Logger } from '../logger';
import type { RemoteNodeAuditRecord } from './audit';

/** The agent bundle this host serves: what an `update` offers. */
export interface ServedAgent {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

export type NodeUpdatePhase = 'offered' | 'deferred' | 'updating' | 'updated' | 'failed';

/**
 * Why the hub asks: the node's `hello`, the end of one of its turns (`turn-ended` — it may be idle now), or a keep-alive
 * round (`tick`). A deferral's wait holds back only the rounds; a failure's back-off holds back all three.
 */
export type OfferCause = 'hello' | 'turn-ended' | 'tick';

/** What the settings 노드 tab shows next to a node. */
export interface NodeUpdateStatus {
  readonly phase: NodeUpdatePhase;
  /** The version the update goes to. */
  readonly version: string;
  /** `failed`: the fixed code. */
  readonly reason?: string;
  /** When the phase began (ms). */
  readonly at: number;
  /** `failed` · `deferred`: the next offer not before (ms). */
  readonly retryAt?: number;
}

export interface AgentUpdateTiming {
  /** The wait after the first failure (ms); it doubles with each failure in a row… */
  readonly retryInitialMs: number;
  /** …up to this (ms). */
  readonly retryMaxMs: number;
  /** The wait after the first deferral in a row (ms); it doubles… */
  readonly deferRetryMs: number;
  /** …up to this (ms). */
  readonly deferMaxMs: number;
  /** An offer the node has not answered within this is `failed (no-answer)` (the fetch and check take seconds). */
  readonly answerTimeoutMs: number;
  /** A node `updating` that has not come back on the new version within this is `failed (not-updated)`. */
  readonly restartTimeoutMs: number;
}

export const DEFAULT_AGENT_UPDATE_TIMING: AgentUpdateTiming = {
  retryInitialMs: 10 * 60_000,
  retryMaxMs: 6 * 60 * 60_000,
  deferRetryMs: 60_000,
  deferMaxMs: 60 * 60_000,
  answerTimeoutMs: 10 * 60_000,
  restartTimeoutMs: 15 * 60_000,
};

export interface AgentUpdatesOptions {
  /** The bundle served now (re-read when it changes on disk), or undefined: none, or its banner names no version. */
  readonly served: () => ServedAgent | undefined;
  readonly audit?: (record: RemoteNodeAuditRecord) => void;
  readonly now?: () => number;
  readonly timing?: Partial<AgentUpdateTiming>;
}

interface Entry {
  readonly version: string;
  readonly sha256: string;
  phase: NodeUpdatePhase;
  reason?: string;
  at: number;
  /** When it began to restart into the update, on the clock that is never set (`performance.now()`). */
  restartsSince?: number;
  /** Failures in a row for this version. */
  failures: number;
  /** Deferrals in a row for this version. */
  defers: number;
  /** The next offer not before (ms). */
  retryAt: number;
}

const logger = new Logger('NodeAgentUpdates');

export class NodeAgentUpdates {
  private readonly served: () => ServedAgent | undefined;
  private readonly audit: (record: RemoteNodeAuditRecord) => void;
  private readonly now: () => number;
  private readonly timing: AgentUpdateTiming;
  private readonly entries = new Map<string, Entry>();

  constructor(options: AgentUpdatesOptions) {
    this.served = options.served;
    this.audit = options.audit ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.timing = { ...DEFAULT_AGENT_UPDATE_TIMING, ...options.timing };
  }

  /**
   * The `update` to send `nodeId` now, or undefined. `agentVersion` is its live hello's; `idle`: the hub holds no turn
   * of it (no channel asked for, open, or not confirmed ended); `cause`: why the hub asks.
   */
  offer(nodeId: string, agentVersion: string, idle: boolean, cause: OfferCause = 'tick'): UpdateFrame | undefined {
    let served: ServedAgent | undefined;
    try {
      served = this.served();
    } catch (error) {
      logger.warn('The served agent bundle could not be read; no update offered', { error: (error as Error)?.name });
      return undefined;
    }
    if (!served) return undefined;
    if (!agentAtLeast(agentVersion, NODE_UPDATE_AGENT_VERSION)) return undefined;
    if (agentAtLeast(agentVersion, served.version)) return undefined;
    const now = this.now();
    let entry = this.entries.get(nodeId);
    // A newer served bundle (a deploy) starts over: nothing of the old one's failures carries.
    if (entry && (entry.version !== served.version || entry.sha256 !== served.sha256)) entry = undefined;
    if (entry?.phase === 'offered') {
      if (now - entry.at < this.timing.answerTimeoutMs) return undefined;
      this.fail(nodeId, entry, 'no-answer');
    }
    if (entry?.phase === 'updating') {
      if (now - entry.at < this.timing.restartTimeoutMs) return undefined;
      this.fail(nodeId, entry, 'not-updated');
    }
    // A deferral waits only for its turn to end: the node's last turn ending (or its next hello) offers again at once.
    const waitsOut = entry?.phase !== 'deferred' || cause === 'tick';
    if (entry && waitsOut && now < entry.retryAt) return undefined;
    if (!idle) return undefined;
    const next: Entry = {
      version: served.version,
      sha256: served.sha256,
      phase: 'offered',
      at: now,
      failures: entry?.failures ?? 0,
      defers: entry?.defers ?? 0,
      retryAt: 0,
    };
    this.entries.set(nodeId, next);
    this.record(nodeId, next.version, 'offered', `from ${agentVersion}`);
    return { type: 'update', version: served.version, sha256: served.sha256, size: served.size };
  }

  /** `nodeId` said hello with `agentVersion`: the end of an update it was given, either way. */
  hello(nodeId: string, agentVersion: string): void {
    const entry = this.entries.get(nodeId);
    if (!entry) return;
    if (agentAtLeast(agentVersion, entry.version)) {
      if (entry.phase === 'updated') return;
      entry.phase = 'updated';
      entry.reason = undefined;
      entry.at = this.now();
      entry.failures = 0;
      entry.defers = 0;
      entry.retryAt = 0;
      this.record(nodeId, entry.version, 'done');
      return;
    }
    if (entry.phase === 'updating') this.fail(nodeId, entry, 'not-updated');
    // A reconnect with the offer unanswered: the node may have died fetching it — not offered again at once.
    else if (entry.phase === 'offered') this.fail(nodeId, entry, 'no-answer');
  }

  /** The node's answer to an offer — or its report, after a rollback, of a bundle that did not come up. */
  answered(nodeId: string, frame: UpdateDeferredFrame | UpdatingFrame | UpdateFailedFrame): void {
    const entry = this.entries.get(nodeId);
    if (!entry || entry.version !== frame.version) {
      if (frame.type !== 'update-failed') {
        logger.info('A node answered an update this side did not offer; ignored', { nodeId, type: frame.type });
        return;
      }
      // A report with no offer behind it here (this host restarted since): kept, and the next offer waits.
      const served = this.safeServed();
      const fresh: Entry = {
        version: frame.version,
        sha256: served?.version === frame.version ? served.sha256 : '',
        phase: 'failed',
        at: this.now(),
        failures: 0,
        defers: 0,
        retryAt: 0,
      };
      this.entries.set(nodeId, fresh);
      this.fail(nodeId, fresh, frame.reason);
      return;
    }
    // Its connection broke while it fetched the bundle, and it went on: this is the answer that was missing.
    if (entry.reason === 'no-answer') {
      entry.phase = 'offered';
      entry.reason = undefined;
      entry.failures -= 1; // it was no failure
    }
    switch (frame.type) {
      case 'update-deferred': {
        if (entry.phase !== 'offered') return;
        entry.phase = 'deferred';
        entry.at = this.now();
        entry.defers += 1;
        entry.retryAt = entry.at + Math.min(this.timing.deferRetryMs * 2 ** (entry.defers - 1), this.timing.deferMaxMs);
        this.record(nodeId, entry.version, 'deferred');
        return;
      }
      case 'updating':
        if (entry.phase !== 'offered') return;
        entry.phase = 'updating';
        entry.at = this.now();
        entry.restartsSince = performance.now();
        this.record(nodeId, entry.version, 'updating');
        return;
      case 'update-failed':
        // The node's own code for a failure this side already saw (it came back on the old version): the same failure.
        if (entry.phase === 'failed' && entry.reason === 'not-updated') {
          entry.reason = frame.reason;
          this.record(nodeId, entry.version, 'failed', frame.reason);
          return;
        }
        if (entry.phase === 'updated') return;
        this.fail(nodeId, entry, frame.reason);
        return;
    }
  }

  /** How long `nodeId`'s agent has been restarting into an update (ms), or undefined: it is not. */
  updatingFor(nodeId: string): number | undefined {
    const entry = this.entries.get(nodeId);
    return entry?.phase === 'updating' ? performance.now() - (entry.restartsSince ?? 0) : undefined;
  }

  /** What became of `nodeId`'s update, while this host remembers one. */
  statusOf(nodeId: string): NodeUpdateStatus | undefined {
    const entry = this.entries.get(nodeId);
    if (!entry) return undefined;
    return {
      phase: entry.phase,
      version: entry.version,
      ...(entry.reason ? { reason: entry.reason } : {}),
      at: entry.at,
      ...((entry.phase === 'failed' || entry.phase === 'deferred') && entry.retryAt ? { retryAt: entry.retryAt } : {}),
    };
  }

  /** The node is deleted. */
  forget(nodeId: string): void {
    this.entries.delete(nodeId);
  }

  private safeServed(): ServedAgent | undefined {
    try {
      return this.served();
    } catch {
      return undefined;
    }
  }

  private fail(nodeId: string, entry: Entry, reason: string): void {
    entry.phase = 'failed';
    entry.reason = reason;
    entry.at = this.now();
    entry.failures += 1;
    entry.retryAt = entry.at + Math.min(this.timing.retryInitialMs * 2 ** (entry.failures - 1), this.timing.retryMaxMs);
    this.record(nodeId, entry.version, 'failed', reason);
  }

  private record(
    nodeId: string,
    version: string,
    outcome: NonNullable<RemoteNodeAuditRecord['outcome']>,
    reason?: string,
  ): void {
    logger.info('Node agent update', { nodeId, version, outcome, ...(reason ? { reason } : {}) });
    try {
      this.audit({ action: 'node.update', nodeId, version, outcome, ...(reason ? { reason } : {}) });
    } catch (error) {
      logger.warn('A node update step could not be put on the audit ledger', { error: (error as Error)?.name });
    }
  }
}
