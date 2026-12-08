/**
 * RN-6 (#1537, ADR 0003 §5 · ADR 0004, .prd/42 §3 `rpc` · R21) — the processes of the cards placed on remote nodes, as
 * the dashboard reads a main card's: the 프로세스 tab, the card's node badge, pause and resume.
 *
 * A node card's processes are not on this host. Its node samples them (the turn's CLI tree, with the same sampler the
 * main host's monitor uses — `@soma/common/process-sampler`) and answers the live turn's `rpc` `processes` call on that
 * turn's own data connection; a pause or resume is that turn's `process-control` call, and the node checks the pid and
 * its start time against its own tree (RN-1's identity rule) before it signals. Each card is asked through its own
 * turn only, so one card's tree never holds — or signals — another card's process.
 *
 * The node is not trusted (R3, R20): an answer that is late, incomplete, of the wrong shape or about another session is a
 * failure — no sample is shown for it and no pause is reported done. The node on the card is this host's (the
 * registry's id and name), never what the node calls itself, and every process name and command the node sends goes
 * through this host's redactor. Who may read and who may pause is the dashboard's rule (the owner and admins — the
 * same as on a main card); the node only answers about its own turn.
 *
 * A node card between turns has no live turn, and so no tree. A process in depth (the detail view) is not read on a
 * node: `unsupported`.
 */

import {
  decodeProcessControlAnswer,
  decodeTurnProcessSnapshot,
  encodeProcessControlCall,
} from '@soma/common/process-sampler/rpc';
import type { NodeProcessSnapshot, ProcessControlResult } from '@soma/common/process-sampler/types';
import type { ProcessControlInput, ProcessInspectInput } from '../process-monitor/process-monitor';
import type { ProcessInspectResult } from '../process-monitor/types';
import type { NodeTurnCaller } from './node-turns';

export type { NodeTurnCaller } from './node-turns';

const DEFAULT_INTERVAL_MS = 5_000;

export interface NodeProcessHostOptions {
  /** The live node turns, each with its own `rpc` (`NodeTurns.liveCallers`). */
  readonly callers: () => readonly NodeTurnCaller[];
  /** A node's name as registered (`RemoteNodeRegistry`), for the card's badge and the tab's node line. */
  readonly nodeName?: (nodeId: string) => string | undefined;
  /** This host's redactor, over every name and command a node sends (`redactSecrets`). */
  readonly redact?: (text: string) => string;
  readonly now?: () => number;
  readonly intervalMs?: number;
  readonly logger?: { warn(message: string, meta?: unknown): void };
  /**
   * Whether a node's agent answers `processes` and `process-control` (`hub.answersProcesses`: 0.1.1 on). An older agent
   * ends the turn's channel on such a call, so its turns are never asked. Absent: every node answers (tests).
   */
  readonly answers?: (nodeId: string) => boolean;
}

type Listener = (snapshots: readonly NodeProcessSnapshot[]) => void;

/** #1642 — what soma-work's node cards use on one node now (the dashboard's 기타 노드 가용량 tile). */
export interface NodeUsage {
  readonly cards: number;
  readonly processCount: number;
  /** 100 is one core, as everywhere. */
  readonly cpuPercent: number;
  readonly rssBytes: number;
  /** Live cards whose processes are not read (yet, or their last read failed): the figures are a floor, not a zero. */
  readonly unread: number;
}

/** One node card's tree, as last read from its node — through which turn. */
interface Kept {
  /** The turn it was read through (`NodeTurns` makes one caller per turn): another turn of the card does not see it. */
  readonly caller: NodeTurnCaller;
  readonly snapshot: NodeProcessSnapshot;
  /** When this host read it (the node's clock is not this host's). */
  readonly at: number;
}

export class NodeProcessHost {
  private readonly now: () => number;
  /** By card; each entry names the turn it came from, so a card's next turn never shows its previous turn's tree. */
  private readonly kept = new Map<string, Kept>();
  /** By turn: a card's next turn never joins its previous turn's read in flight. */
  private readonly reading = new Map<NodeTurnCaller, Promise<NodeProcessSnapshot>>();
  private readonly listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: NodeProcessHostOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The registered name of a node (the badge reads it instead of the id). */
  nameOf(nodeId: string): string | undefined {
    return this.options.nodeName?.(nodeId);
  }

  /** The card's tree as last read through its live turn, or null (no live turn, or its last read failed). */
  latest(sessionKey: string): NodeProcessSnapshot | null {
    const kept = this.kept.get(sessionKey);
    if (!kept) return null;
    return kept.caller === this.callerOf(sessionKey) ? kept.snapshot : null;
  }

  /**
   * #1642 — what the node cards use on each node: every live turn is a card of its node (the registry's id), its last
   * tree summed in; a live card with no tree read (not yet, or its last read failed) is counted as `unread`, never as a
   * zero. A card whose turn ended counts nowhere.
   */
  usageByNode(): Map<string, NodeUsage> {
    const out = new Map<string, NodeUsage>();
    for (const caller of this.options.callers()) {
      const was = out.get(caller.nodeId) ?? { cards: 0, processCount: 0, cpuPercent: 0, rssBytes: 0, unread: 0 };
      const kept = this.kept.get(caller.sessionKey);
      if (!kept || kept.caller !== caller) {
        out.set(caller.nodeId, { ...was, cards: was.cards + 1, unread: was.unread + 1 });
        continue;
      }
      let { processCount, cpuPercent, rssBytes } = was;
      for (const s of kept.snapshot.sessions) {
        processCount += s.processCount;
        cpuPercent += s.cpuPercent;
        rssBytes += s.rssBytes;
      }
      out.set(caller.nodeId, { cards: was.cards + 1, processCount, cpuPercent, rssBytes, unread: was.unread });
    }
    return out;
  }

  /**
   * The card's tree no older than `maxAgeMs` (asks its node when the last read is older). Null when the card has no
   * live node turn. Rejects when the node's answer is late, incomplete or not the card's — never a stale tree instead.
   */
  async fresh(sessionKey: string, maxAgeMs = 1_000): Promise<NodeProcessSnapshot | null> {
    const caller = this.callerOf(sessionKey);
    if (!caller) {
      this.kept.delete(sessionKey);
      return null;
    }
    const kept = this.kept.get(sessionKey);
    if (kept && kept.caller === caller && this.now() - kept.at <= maxAgeMs) return kept.snapshot;
    return this.read(caller);
  }

  /**
   * Pause or resume one process of the card's tree, on its node. The node signals only a process of that turn's tree
   * with the start time the tab showed; its refusal is the answer. No live turn: `not-found`. An answer that is not
   * exactly done or refused rejects.
   */
  async control(input: ProcessControlInput): Promise<ProcessControlResult> {
    const caller = this.callerOf(input.sessionKey);
    if (!caller) {
      const live = this.options.callers().some((c) => c.sessionKey === input.sessionKey);
      return { ok: false, reason: live ? 'unsupported' : 'not-found' };
    }
    const answer = await caller.call(
      'process-control',
      encodeProcessControlCall({ pid: input.pid, startToken: input.startToken, action: input.action }),
    );
    const result = decodeProcessControlAnswer(answer, { pid: input.pid });
    if (result.ok) {
      // The card's tab and badge show the new state from the node's next answer, now.
      try {
        await this.read(caller);
        this.emit();
      } catch (error) {
        this.options.logger?.warn('A node card’s processes could not be read after a pause or resume', {
          sessionKey: input.sessionKey,
          error: (error as Error)?.message,
        });
      }
    }
    return result;
  }

  /** A process in depth is not read on a node. */
  async inspect(_input: ProcessInspectInput): Promise<ProcessInspectResult> {
    return { ok: false, reason: 'unsupported' };
  }

  /** Called after every round with every node card's tree that was read; returns the unsubscribe function. */
  onSample(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Ask every live node turn now. A card whose turn ended, or whose read failed, keeps no tree. */
  async sampleAll(): Promise<NodeProcessSnapshot[]> {
    const callers = this.askable();
    const live = new Set(callers);
    for (const [key, kept] of [...this.kept]) if (!live.has(kept.caller)) this.kept.delete(key);
    const reads = await Promise.allSettled(callers.map((caller) => this.read(caller)));
    reads.forEach((read, i) => {
      if (read.status === 'rejected') {
        this.options.logger?.warn('A node card’s processes could not be read', {
          sessionKey: callers[i]?.sessionKey,
          error: (read.reason as Error)?.message,
        });
      }
    });
    return this.emit();
  }

  /** Read every live node turn every 5 s while there is one (or a card still shows a tree). */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.askable().length === 0 && this.kept.size === 0) return;
      this.sampleAll().catch((error: Error) =>
        this.options.logger?.warn('Node card process round failed', { error: error?.message }),
      );
    }, this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The live turns this host may ask: those on a node whose agent answers (`answers`). */
  private askable(): NodeTurnCaller[] {
    const answers = this.options.answers;
    return this.options.callers().filter((c) => !answers || answers(c.nodeId));
  }

  private callerOf(sessionKey: string): NodeTurnCaller | undefined {
    return this.askable().find((c) => c.sessionKey === sessionKey);
  }

  private emit(): NodeProcessSnapshot[] {
    const live = new Set(this.askable());
    const snapshots = [...this.kept.values()].filter((k) => live.has(k.caller)).map((k) => k.snapshot);
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshots);
      } catch (error) {
        this.options.logger?.warn('Node card process listener failed', { error: (error as Error)?.message });
      }
    }
    return snapshots;
  }

  /**
   * One read of a card's tree from its turn (a read already running for that turn is joined). An answer that comes
   * after the card's next turn started is the previous turn's: not kept, not pushed — the read fails.
   */
  private read(caller: NodeTurnCaller): Promise<NodeProcessSnapshot> {
    const running = this.reading.get(caller);
    if (running) return running;
    const reading = (async () => {
      try {
        const answer = await caller.call('processes', {});
        const decoded = decodeTurnProcessSnapshot(answer, { sessionKey: caller.sessionKey });
        if (this.callerOf(caller.sessionKey) !== caller) {
          throw new Error('the card’s turn changed while its processes were read');
        }
        const at = this.now();
        const redact = this.options.redact ?? ((text: string) => text);
        const snapshot: NodeProcessSnapshot = {
          node: { ...decoded.node, nodeId: caller.nodeId },
          sampledAt: at,
          sessions: decoded.session
            ? [
                {
                  ...decoded.session,
                  nodeId: caller.nodeId,
                  sampledAt: at,
                  processes: decoded.session.processes.map((p) => ({
                    ...p,
                    name: redact(p.name),
                    command: redact(p.command),
                  })),
                },
              ]
            : [],
          unattributed: { processCount: 0, cpuPercent: 0, rssBytes: 0 },
        };
        this.kept.set(caller.sessionKey, { caller, snapshot, at });
        return snapshot;
      } catch (error) {
        // Not a sample: the card shows no tree rather than an old one as if it were now (another turn's stays).
        if (this.kept.get(caller.sessionKey)?.caller === caller) this.kept.delete(caller.sessionKey);
        throw error;
      } finally {
        this.reading.delete(caller);
      }
    })();
    this.reading.set(caller, reading);
    return reading;
  }
}
