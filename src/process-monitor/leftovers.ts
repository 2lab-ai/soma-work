/**
 * #1555 — the processes a task leaves behind are soma-work's to account for: a person's instruction started them.
 *
 * The tree sampler already keeps counting a process under its task after its parent exits, but only in memory: a
 * restart (every deploy) forgot them, and once the card closed nothing showed them while they kept using CPU and
 * memory — a VM CLI or a dev server, sometimes a whole core. This book
 *
 * - records every process of every task's tree but a live task's own Claude Code (what a restart could leave behind),
 *   with the task's owner and title, in `DATA_DIR/process-leftovers.json` (atomic, `.bak` — `rules/config.md`);
 * - on start hands them back to the sampler, which checks each one's start time (a pid reused since is dropped);
 * - keeps the owner and title of a task whose card closed, so its leftovers still say whose they are;
 * - builds the main node view: every process soma-work started, by task, each flagged when it is a leftover.
 *
 * A leftover: every process of a task whose Claude Code is gone or whose card is gone; while the task runs, a process
 * that fell off its tree (`role: 'orphan'`) and everything under it.
 */
import { readFileSync } from 'node:fs';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { Logger } from '../logger';
import type {
  NodeProcessRow,
  NodeProcessSnapshot,
  NodeProcessView,
  NodeTaskGroup,
  ProcessSample,
  SessionProcessDetail,
} from './types';

export const LEFTOVERS_FILE = 'process-leftovers.json';
/** Writes come at most this often (a busy tree changes every sample). */
const SAVE_DELAY_MS = 10_000;
/** The most entries kept (a runaway fork must not grow the file without bound). */
const MAX_ENTRIES = 5_000;
/**
 * A task the samples do not show keeps its owner and recorded processes this long: a record just handed back or a
 * stray just adopted (a sample begun before the adoption cannot show it), or rows `ps` missed for a sample.
 */
const UNSEEN_GRACE_MS = 60_000;

const logger = new Logger('ProcessLeftovers');
const warn = (message: string, detail?: unknown) => logger.warn(message, detail);

/** Who a task belongs to and what it is called — kept after its card closes. */
export interface LeftoverMeta {
  readonly ownerId: string;
  readonly ownerName?: string;
  readonly title?: string;
  /** Found by the folder scan (no task tree ever held it). */
  readonly stray?: boolean;
}

/** One process to find again after a restart. */
export interface LeftoverEntry {
  readonly sessionKey: string;
  readonly pid: number;
  readonly startToken: string;
  readonly depth: number;
  readonly ppid: number;
}

interface LeftoverFile {
  version: 1;
  savedAt: number;
  sessions: Record<string, LeftoverMeta>;
  entries: LeftoverEntry[];
}

/** A live task's owner and title from the daemon's sessions; `undefined` when the task is not on the board. */
export type LiveTaskLookup = (sessionKey: string) => LeftoverMeta | undefined;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function parseFile(raw: unknown): LeftoverFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const { version, sessions, entries } = raw as { version?: unknown; sessions?: unknown; entries?: unknown };
  if (version !== 1) throw new Error(`unknown version ${String(version)}`);
  // A record without its two containers is damaged, not empty: throwing lets the reader try the backup.
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions))
    throw new Error('sessions is not an object');
  if (!Array.isArray(entries)) throw new Error('entries is not a list');
  const cleanSessions: Record<string, LeftoverMeta> = {};
  // This file is only ever written whole by the book: a task without an owner or an entry without its identity is
  // damage too (the backup is read instead).
  for (const [key, v] of Object.entries(sessions as Record<string, unknown>)) {
    const m = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const ownerId = str(m.ownerId);
    if (!key || !ownerId) throw new Error(`task ${key || '(empty)'} has no owner`);
    cleanSessions[key] = {
      ownerId,
      ...(str(m.ownerName) ? { ownerName: str(m.ownerName) } : {}),
      ...(str(m.title) ? { title: str(m.title) } : {}),
      ...(m.stray === true ? { stray: true } : {}),
    };
  }
  const cleanEntries: LeftoverEntry[] = [];
  for (const v of entries) {
    const e = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const pid = Number(e.pid);
    const ppid = Number(e.ppid);
    const depth = Number(e.depth);
    const sessionKey = str(e.sessionKey);
    const startToken = str(e.startToken);
    if (!sessionKey || !startToken || !Number.isSafeInteger(pid) || pid <= 1)
      throw new Error(`entry ${String(e.pid)} has no task, start time or pid`);
    cleanEntries.push({
      sessionKey,
      pid,
      startToken,
      depth: Number.isSafeInteger(depth) && depth >= 0 ? depth : 1,
      ppid: Number.isSafeInteger(ppid) ? ppid : 1,
    });
  }
  return {
    version: 1,
    savedAt: Number((raw as { savedAt?: unknown }).savedAt) || 0,
    sessions: cleanSessions,
    entries: cleanEntries,
  };
}

/** The record's `version`, read without validating anything else; undefined when the file is missing or not JSON. */
function recordVersion(file: string): number | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown } | null;
    return typeof raw?.version === 'number' ? raw.version : undefined;
  } catch {
    return undefined; // missing or damaged: the backup reader decides
  }
}

/** The pids of a task's tree that are leftovers while the task runs: an orphan and everything under it. */
export function detachedPids(tree: Pick<SessionProcessDetail, 'processes'>): Set<number> {
  const byPid = new Map(tree.processes.map((p) => [p.pid, p]));
  const out = new Set<number>();
  for (const start of tree.processes) {
    const seen = new Set<number>();
    for (let cur: ProcessSample | undefined = start; cur && !seen.has(cur.pid); cur = byPid.get(cur.ppid)) {
      seen.add(cur.pid);
      if (cur.role === 'root') break;
      if (cur.role === 'orphan' || out.has(cur.pid)) {
        out.add(start.pid);
        break;
      }
    }
  }
  return out;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export interface LeftoverBookOptions {
  /** The record's path; `null` keeps it in memory only (tests). */
  readonly file: string | null;
  readonly lookup: LiveTaskLookup;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export class LeftoverBook {
  private sessions = new Map<string, LeftoverMeta>();
  /** Tasks the samples do not show, and since when: kept with their owner and record for {@link UNSEEN_GRACE_MS}. */
  private readonly unseen = new Map<string, number>();
  private entries: LeftoverEntry[] = [];
  private signature = '';
  /** The record on disk is behind memory (a change not written yet, or a write that failed). */
  private dirty = false;
  private timer: unknown = null;
  private writable = true;
  private readonly now: () => number;

  constructor(private readonly opts: LeftoverBookOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Read the record: the processes to hand back to the sampler. A record that cannot be read is never overwritten. */
  load(): LeftoverEntry[] {
    if (!this.opts.file) return [];
    // A record a newer soma-work wrote (a rollback) is left as it is: neither read nor overwritten with this format.
    const newer = recordVersion(this.opts.file);
    if (newer !== undefined && newer > 1) {
      this.writable = false;
      logger.error('Process leftover record written by a newer soma-work — kept as it is, not read', {
        version: newer,
      });
      return [];
    }
    try {
      const data = readJsonWithBackup(this.opts.file, parseFile, { warn });
      if (!data) return [];
      this.sessions = new Map(Object.entries(data.sessions));
      this.entries = data.entries.filter((e) => this.sessions.has(e.sessionKey));
      this.signature = this.signatureOf();
      // The monitor may already be sampling: a sample begun before these are handed back cannot show them.
      const at = this.now();
      for (const key of this.sessions.keys()) this.unseen.set(key, at);
      return [...this.entries];
    } catch (error) {
      this.writable = false;
      logger.error('Process leftover record unreadable — leftovers from before this start are not tracked', {
        error: (error as Error)?.message ?? String(error),
      });
      return [];
    }
  }

  /** The task's owner and title: the live session's, else what was kept while it lived (or what the scan found). */
  metaOf(sessionKey: string): LeftoverMeta | undefined {
    return this.opts.lookup(sessionKey) ?? this.sessions.get(sessionKey);
  }

  /** Whether the task is on the board now. */
  isLive(sessionKey: string): boolean {
    return this.opts.lookup(sessionKey) !== undefined;
  }

  /**
   * A process the folder scan found: kept under its task (or a stray key) with the folder's owner. A live task's owner
   * is kept too — its card may close before the next sample shows the process.
   */
  noteStray(sessionKey: string, meta: LeftoverMeta): void {
    if (!this.sessions.has(sessionKey)) this.sessions.set(sessionKey, meta);
    this.unseen.set(sessionKey, this.now());
  }

  /**
   * After every sample: every task process but a live task's Claude Code is recorded (what a restart could leave),
   * with its task's owner and title — a closed card's lingering Claude Code is a leftover like the rest. A task the
   * sample does not show keeps its owner and recorded processes for {@link UNSEEN_GRACE_MS}, then is forgotten.
   */
  noteSample(snapshot: NodeProcessSnapshot): void {
    const now = this.now();
    const entries: LeftoverEntry[] = [];
    const sessions = new Map<string, LeftoverMeta>();
    const shown = new Set<string>();
    for (const s of snapshot.sessions) {
      shown.add(s.sessionKey);
      this.unseen.delete(s.sessionKey);
      const liveMeta = this.opts.lookup(s.sessionKey);
      const meta = liveMeta ?? this.sessions.get(s.sessionKey);
      if (!meta) continue; // no owner known: nothing a person could act on
      for (const p of s.processes) {
        if (p.role === 'root' && liveMeta) continue;
        if (entries.length >= MAX_ENTRIES) break;
        entries.push({ sessionKey: s.sessionKey, pid: p.pid, startToken: p.startToken, depth: p.depth, ppid: p.ppid });
      }
      if (s.processes.length > 0) sessions.set(s.sessionKey, meta);
    }
    for (const key of this.sessions.keys()) if (!shown.has(key) && !this.unseen.has(key)) this.unseen.set(key, now);
    for (const [key, since] of [...this.unseen]) {
      const meta = this.sessions.get(key);
      if (!meta || now - since >= UNSEEN_GRACE_MS) {
        this.unseen.delete(key);
        continue;
      }
      sessions.set(key, meta);
      for (const e of this.entries) if (e.sessionKey === key && entries.length < MAX_ENTRIES) entries.push(e);
    }
    this.entries = entries;
    this.sessions = sessions;
    const signature = this.signatureOf();
    if (signature !== this.signature) {
      this.signature = signature;
      this.dirty = true;
    }
    // A write that failed is tried again on a later sample even when nothing changed since.
    if (this.dirty) this.scheduleSave();
  }

  /** Write now (the daemon is going away). */
  flush(): void {
    if (this.timer !== null) {
      (this.opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer);
      this.timer = null;
    }
    this.save();
  }

  /** The main node view: every task's processes, each flagged when it is a leftover; busiest task first. */
  view(snapshot: NodeProcessSnapshot): NodeProcessView {
    const tasks: NodeTaskGroup[] = [];
    let total = { processCount: 0, cpuPercent: 0, rssBytes: 0 };
    let left = { processCount: 0, cpuPercent: 0, rssBytes: 0 };
    for (const s of snapshot.sessions) {
      const live = this.isLive(s.sessionKey);
      const meta = this.metaOf(s.sessionKey);
      const ended = !live || !s.rootAlive;
      const detached = ended ? null : detachedPids(s);
      const processes: NodeProcessRow[] = s.processes.map((p) => ({
        ...p,
        leftover: ended || (detached?.has(p.pid) ?? false),
      }));
      const mine = processes.filter((p) => p.leftover);
      const group: NodeTaskGroup = {
        sessionKey: s.sessionKey,
        title: meta?.title ?? '',
        ownerId: meta?.ownerId ?? '',
        ownerName: meta?.ownerName ?? '',
        live,
        rootAlive: s.rootAlive,
        stray: meta?.stray === true,
        processCount: processes.length,
        cpuPercent: round1(processes.reduce((n, p) => n + p.cpuPercent, 0)),
        rssBytes: processes.reduce((n, p) => n + p.rssBytes, 0),
        leftoverCount: mine.length,
        leftoverCpuPercent: round1(mine.reduce((n, p) => n + p.cpuPercent, 0)),
        leftoverRssBytes: mine.reduce((n, p) => n + p.rssBytes, 0),
        processes,
      };
      tasks.push(group);
      total = {
        processCount: total.processCount + group.processCount,
        cpuPercent: total.cpuPercent + group.cpuPercent,
        rssBytes: total.rssBytes + group.rssBytes,
      };
      left = {
        processCount: left.processCount + group.leftoverCount,
        cpuPercent: left.cpuPercent + group.leftoverCpuPercent,
        rssBytes: left.rssBytes + group.leftoverRssBytes,
      };
    }
    tasks.sort((a, b) => b.cpuPercent - a.cpuPercent || b.rssBytes - a.rssBytes);
    return {
      node: snapshot.node,
      sampledAt: snapshot.sampledAt,
      tasks,
      totals: { ...total, cpuPercent: round1(total.cpuPercent) },
      leftovers: { ...left, cpuPercent: round1(left.cpuPercent) },
      unattributed: snapshot.unattributed,
    };
  }

  private signatureOf(): string {
    const keys = this.entries.map((e) => `${e.sessionKey}|${e.pid}|${e.startToken}`).sort();
    const metas = [...this.sessions].map(([k, m]) => `${k}|${m.ownerId}|${m.title ?? ''}|${m.stray ? 1 : 0}`).sort();
    return `${keys.join(',')}#${metas.join(',')}`;
  }

  private scheduleSave(): void {
    if (!this.opts.file || !this.writable || this.timer !== null) return;
    const set = this.opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref?.());
    this.timer = set(() => {
      this.timer = null;
      this.save();
    }, SAVE_DELAY_MS);
  }

  private save(): void {
    if (!this.opts.file || !this.writable) return;
    const data: LeftoverFile = {
      version: 1,
      savedAt: this.now(),
      sessions: Object.fromEntries(this.sessions),
      entries: this.entries,
    };
    try {
      atomicWriteJson(this.opts.file, data, { warn });
      this.dirty = false;
    } catch (error) {
      logger.warn('Process leftover record could not be written', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }
}
