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

export interface TaskOfFolder {
  readonly sessionKey: string;
  readonly meta: LeftoverMeta;
}

export interface LeftoverKeeperDeps {
  readonly monitor: KeptMonitor;
  readonly book: LeftoverBook;
  /** The scan's reads; absent: no folder scan (a platform with no working-folder reader). */
  readonly scan?: Omit<StrayScanDeps, 'tracked'>;
  /** The task that works, or worked, in this session folder (its key and owner), if the daemon knows one. */
  readonly taskOfFolder: (ownerId: string, folder: string) => Promise<TaskOfFolder | undefined>;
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

  private async adoptStrays(found: readonly StrayProcess[]): Promise<number> {
    if (found.length === 0) return 0;
    // Each folder is looked up once: a task often leaves several processes.
    const tasks = new Map<string, TaskOfFolder | undefined>();
    for (const p of found) {
      const key = strayKey(p.ownerId, p.folder);
      if (p.folder && !tasks.has(key)) tasks.set(key, await this.deps.taskOfFolder(p.ownerId, p.folder));
    }
    const entries: Array<{ sessionKey: string; pid: number; startToken: string; depth: number; ppid: number }> = [];
    for (const p of found) {
      const key = strayKey(p.ownerId, p.folder);
      const task = tasks.get(key);
      const sessionKey = task?.sessionKey ?? key;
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

/** What the folder match reads of a task: a live session's or an archived one's. */
export interface FolderTask {
  readonly sessionKey: string;
  readonly ownerId: string;
  readonly ownerName?: string;
  readonly title?: string;
  readonly sessionWorkingDir?: string;
}

/** How long after its close a task's leftover is still given to it. */
const CLOSED_TASK_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * The task that worked in this session folder (`session_<ms>_<id>` under the owner's folder): a live session first,
 * else the latest archived one of the same owner whose working folder it was. Undefined when none did (a stray key).
 * `newestArchived` gives the newest archive since a time that a test accepts; none is older than the folder.
 */
export async function findTaskOfFolder(
  ownerId: string,
  folder: string,
  live: Iterable<FolderTask>,
  newestArchived: (since: number, is: (task: FolderTask) => boolean) => Promise<FolderTask | undefined>,
): Promise<TaskOfFolder | undefined> {
  const base = (dir: string | undefined) => (dir ? (dir.replace(/\/+$/, '').split('/').pop() ?? '') : '');
  const workedIn = (t: FolderTask) => t.ownerId === ownerId && base(t.sessionWorkingDir) === folder;
  const madeAt = Number(/^session_(\d+)_/.exec(folder)?.[1] ?? 0);
  const since = Math.max(Date.now() - CLOSED_TASK_MS, madeAt);
  const task = [...live].find(workedIn) ?? (await newestArchived(since, workedIn));
  if (!task) return undefined;
  const { sessionKey, ownerName, title } = task;
  return { sessionKey, meta: { ownerId, ...(ownerName ? { ownerName } : {}), ...(title ? { title } : {}) } };
}
