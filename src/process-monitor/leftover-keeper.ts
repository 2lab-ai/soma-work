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

/** A session folder under its owner's. */
export type TaskFolder = Pick<StrayProcess, 'ownerId' | 'folder'>;

export interface TaskOfFolder {
  readonly sessionKey: string;
  readonly meta: LeftoverMeta;
}

export interface LeftoverKeeperDeps {
  readonly monitor: KeptMonitor;
  readonly book: LeftoverBook;
  /** The scan's reads; absent: no folder scan (a platform with no working-folder reader). */
  readonly scan?: Omit<StrayScanDeps, 'tracked'>;
  /** The tasks that work, or worked, in these session folders, by `strayKey`: those the daemon knows. */
  readonly tasksOfFolders: (folders: readonly TaskFolder[]) => Promise<ReadonlyMap<string, TaskOfFolder>>;
  readonly now?: () => number;
  readonly logger?: { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void };
}

export class LeftoverKeeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastScan = 0;
  /** The last scan that was brought to its end: when it began, and the tasks it found something of. */
  private looked?: { at: number; keys: ReadonlySet<string> };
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
    const at = this.now();
    this.lastScan = at;
    this.scanning = scanStrays({ ...scan, tracked: (pid) => this.deps.monitor.tracks(pid) })
      .then(async (found) => {
        const entries = await this.adoptStrays(found);
        this.looked = { at, keys: new Set(entries.map(({ sessionKey }) => sessionKey)) };
        return entries.length;
      })
      .catch((err) => {
        this.deps.logger?.warn('stray process scan failed', { error: String(err) });
        return 0;
      })
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  /**
   * The tasks a scan that began after `since` found processes of that no tree held, a minute old at most; taken now when
   * there is none. What a tree holds already the samples show. Undefined: nobody could look.
   */
  async strayOf(since: number): Promise<ReadonlySet<string> | undefined> {
    const looked = () => {
      const { at, keys } = this.looked ?? { at: 0, keys: undefined };
      return at > since && this.now() - at <= SCAN_EVERY_MS ? keys : undefined;
    };
    if (!looked()) {
      // One that is under way may have begun before.
      await this.scanning;
      if (!looked()) await this.scanNow(true);
    }
    return looked();
  }

  private async adoptStrays(found: readonly StrayProcess[]): Promise<readonly { sessionKey: string }[]> {
    if (found.length === 0) return [];
    const tasks = await this.deps.tasksOfFolders(found.filter((p) => p.folder));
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
    return entries;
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
 * The task that worked in each of these session folders (`session_<ms>_<id>` under the owner's folder), by `strayKey`:
 * a live session first, else the latest archived one of the same owner whose working folder it was. A folder no task
 * worked in is not in the map. `archivedSince` gives the archives newest first; one pass serves all folders and ends
 * with the last one found.
 */
export async function findTasksOfFolders(
  folders: readonly TaskFolder[],
  live: Iterable<FolderTask>,
  archivedSince: (since: number) => AsyncIterable<FolderTask>,
): Promise<Map<string, TaskOfFolder>> {
  const open = new Set(folders.map((f) => strayKey(f.ownerId, f.folder)));
  const tasks = new Map<string, TaskOfFolder>();
  const take = ({ sessionKey, ownerId, ownerName, title, sessionWorkingDir }: FolderTask) => {
    // An archive is whatever its file says: one bad record must not end the look for the others.
    if (typeof ownerId !== 'string' || typeof sessionWorkingDir !== 'string') return;
    const folder = sessionWorkingDir.replace(/\/+$/, '').split('/').pop();
    if (!folder || !open.delete(strayKey(ownerId, folder))) return;
    const meta = { ownerId, ...(ownerName ? { ownerName } : {}), ...(title ? { title } : {}) };
    tasks.set(strayKey(ownerId, folder), { sessionKey, meta });
  };
  for (const task of live) take(task);
  if (open.size === 0) return tasks;
  for await (const task of archivedSince(Date.now() - CLOSED_TASK_MS)) {
    take(task);
    if (open.size === 0) break;
  }
  return tasks;
}
