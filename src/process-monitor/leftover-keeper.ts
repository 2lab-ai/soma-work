/**
 * #1555 — wires the leftover record and the folder scan to the process monitor: the record's processes are handed
 * back at start, every sample updates the record, and the folder scan runs every minute (and when the main node view
 * asks, at most every 10 s), handing what it finds to the monitor under its task — or under a stray key when no task
 * the daemon knows ran in that folder.
 */
import type { LeftoverBook, LeftoverMeta } from './leftovers';
import { type StrayProcess, type StrayScanDeps, scanStrays, strayKey } from './stray-scan';
import type { NodeProcessSnapshot } from './types';

const SCAN_EVERY_MS = 60_000;
const SCAN_AT_MOST_MS = 10_000;

export interface KeptMonitor {
  adopt(
    entries: ReadonlyArray<{ sessionKey: string; pid: number; startToken: string; depth: number; ppid: number }>,
  ): void;
  tracks(pid: number): boolean;
  onSample(listener: (snapshot: NodeProcessSnapshot) => void): () => void;
}

export interface LeftoverKeeperDeps {
  readonly monitor: KeptMonitor;
  readonly book: LeftoverBook;
  /** The scan's reads; absent: no folder scan (a platform with no working-folder reader). */
  readonly scan?: Omit<StrayScanDeps, 'tracked'>;
  /** The live task that works in this session folder (its key and owner), if the daemon has one. */
  readonly taskOfFolder: (ownerId: string, folder: string) => { sessionKey: string; meta: LeftoverMeta } | undefined;
  readonly now?: () => number;
  readonly logger?: { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void };
}

export class LeftoverKeeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastScan = 0;
  private scanning: Promise<number> | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: LeftoverKeeperDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Hand the record back to the monitor, follow its samples, start the minute scan (and run one now). */
  start(): void {
    const kept = this.deps.book.load();
    if (kept.length > 0) {
      this.deps.monitor.adopt(kept);
      this.deps.logger?.info('process leftovers from before this start handed back to the monitor', {
        count: kept.length,
      });
    }
    this.unsubscribe = this.deps.monitor.onSample((s) => this.deps.book.noteSample(s));
    if (this.deps.scan) {
      void this.scanNow(true);
      this.timer = setInterval(() => void this.scanNow(true), SCAN_EVERY_MS);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.deps.book.flush();
  }

  /** One folder scan (joins one running; skipped within 10 s of the last unless `force`). How many it adopted. */
  scanNow(force = false): Promise<number> {
    const scan = this.deps.scan;
    if (!scan) return Promise.resolve(0);
    if (this.scanning) return this.scanning;
    if (!force && this.now() - this.lastScan < SCAN_AT_MOST_MS) return Promise.resolve(0);
    this.lastScan = this.now();
    this.scanning = scanStrays({ ...scan, tracked: (pid) => this.deps.monitor.tracks(pid) })
      .then((found) => this.adoptStrays(found))
      .catch((err) => {
        this.deps.logger?.warn('stray process scan failed', { error: String(err) });
        return 0;
      })
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  private adoptStrays(found: readonly StrayProcess[]): number {
    if (found.length === 0) return 0;
    const entries: Array<{ sessionKey: string; pid: number; startToken: string; depth: number; ppid: number }> = [];
    for (const p of found) {
      const task = p.folder ? this.deps.taskOfFolder(p.ownerId, p.folder) : undefined;
      const sessionKey = task?.sessionKey ?? strayKey(p.ownerId, p.folder);
      this.deps.book.noteStray(sessionKey, task?.meta ?? { ownerId: p.ownerId, title: p.folder, stray: true });
      entries.push({ sessionKey, pid: p.pid, startToken: p.startToken, depth: 1, ppid: p.ppid });
    }
    this.deps.monitor.adopt(entries);
    this.deps.logger?.info('stray processes in task folders adopted', {
      count: entries.length,
      keys: [...new Set(entries.map((e) => e.sessionKey))],
    });
    return entries.length;
  }
}

let active: LeftoverKeeper | undefined;

export function setActiveLeftoverKeeper(next: LeftoverKeeper | undefined): void {
  active = next;
}

export function getActiveLeftoverKeeper(): LeftoverKeeper | undefined {
  return active;
}

/** What the folder match reads of a task: a live session's or an archived one's. */
export interface FolderTask {
  readonly sessionKey: string;
  readonly ownerId: string;
  readonly ownerName?: string;
  readonly title?: string;
  readonly sessionWorkingDir?: string;
  /** An archived task's time of archiving: the latest wins when a task was closed more than once. */
  readonly archivedAt?: number;
}

/**
 * The task that worked in this session folder (`session_<ms>_<id>` under the owner's folder): a live session first,
 * else the latest archived one of the same owner whose working folder it was. Undefined when none did (a stray key).
 */
export function findTaskOfFolder(
  ownerId: string,
  folder: string,
  live: Iterable<FolderTask>,
  archived: Iterable<FolderTask>,
): { sessionKey: string; meta: LeftoverMeta } | undefined {
  const base = (dir: string | undefined) => (dir ? (dir.replace(/\/+$/, '').split('/').pop() ?? '') : '');
  const meta = (t: FolderTask): LeftoverMeta => ({
    ownerId,
    ...(t.ownerName ? { ownerName: t.ownerName } : {}),
    ...(t.title ? { title: t.title } : {}),
  });
  for (const t of live) {
    if (t.ownerId === ownerId && base(t.sessionWorkingDir) === folder)
      return { sessionKey: t.sessionKey, meta: meta(t) };
  }
  let best: FolderTask | undefined;
  for (const t of archived) {
    if (t.ownerId !== ownerId || base(t.sessionWorkingDir) !== folder) continue;
    if (!best || (t.archivedAt ?? 0) > (best.archivedAt ?? 0)) best = t;
  }
  return best ? { sessionKey: best.sessionKey, meta: meta(best) } : undefined;
}
