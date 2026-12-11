/**
 * #1555 — processes a task started that no tree holds any more: born and orphaned between two samples, or left from
 * before soma-work recorded leftovers (a restart forgot them). Each task works in its owner's fixed folder
 * (`{BASE_DIRECTORY}/{userId}/`, usually a session folder `session_<ms>_<id>` under it), so a process whose parent is
 * gone (PID 1 took it), that runs as the daemon's user and whose working folder is under one of those folders is a
 * task's leftover. The folder names its owner; the session folder names the task when the daemon still knows it.
 *
 * Read-only: one `ps -A`, one working-folder read for the candidates (macOS `lsof -b`, ≈1 s for 350 pids; Linux
 * `/proc`), one start-time re-read for the matches (a pid reused between the reads is never taken).
 */
import { realpathSync } from 'node:fs';
import type { ReadCwds } from '@soma/common/process-sampler/cwd-reader';
import type { RunPs } from '@soma/common/process-sampler/tree-sampler';

/** A process the scan found: its identity, where it works, and whose folder that is. */
export interface StrayProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly startToken: string;
  readonly cwd: string;
  /** The `{userId}` folder it runs in. */
  readonly ownerId: string;
  /** The session folder under it (`session_<ms>_<id>`), '' when it runs elsewhere in the owner's folder. */
  readonly folder: string;
}

/** A Slack user id, as the per-user folder is named. */
const USER_ID = /^[UW][A-Z0-9]{2,}$/;
/**
 * A session folder, also while it is being removed: the end of a session renames it `.session_<ms>_<id>.removing-…`
 * before deleting it, and a process still working in it keeps that path.
 */
const SESSION_FOLDER = /^\.?(session_\d+_[A-Za-z0-9]+)(?:\.removing-[^/]*)?$/;

/** `ps -A -o pid=,ppid=,uid=,lstart=` → rows (lstart's 5 words, single-spaced, as the sampler's start token). */
export function parseStrayPs(out: string): Array<{ pid: number; ppid: number; uid: number; startToken: string }> {
  const rows: Array<{ pid: number; ppid: number; uid: number; startToken: string }> = [];
  for (const line of out.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t.length < 8 || !/^\d+$/.test(t[0]) || !/^\d+$/.test(t[1]) || !/^\d+$/.test(t[2])) continue;
    rows.push({ pid: Number(t[0]), ppid: Number(t[1]), uid: Number(t[2]), startToken: t.slice(3, 8).join(' ') });
  }
  return rows;
}

/**
 * The owner and session folder of a working folder under one of the base folders (`/tmp` and, on macOS, its real
 * path `/private/tmp`), or null when it is not a task's.
 */
export function taskFolderOf(cwd: string, baseDirs: readonly string[]): { ownerId: string; folder: string } | null {
  for (const raw of baseDirs) {
    const base = raw.replace(/\/+$/, '');
    if (!base || !cwd.startsWith(`${base}/`)) continue;
    const [ownerId, folder = ''] = cwd.slice(base.length + 1).split('/');
    if (!USER_ID.test(ownerId)) continue;
    return { ownerId, folder: SESSION_FOLDER.exec(folder)?.[1] ?? '' };
  }
  return null;
}

/** `ps -o pid=,lstart= -p …` → pid → start token. */
function parseStarts(out: string): Map<number, string> {
  const m = new Map<number, string>();
  for (const line of out.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t.length < 6 || !/^\d+$/.test(t[0])) continue;
    m.set(Number(t[0]), t.slice(1, 6).join(' '));
  }
  return m;
}

export interface StrayScanDeps {
  readonly runPs: RunPs;
  readonly readCwds: ReadCwds;
  /** The folders tasks work under: `BASE_DIRECTORY` and its real path. */
  readonly baseDirs: readonly string[];
  /** The daemon's uid: a process of another user is never a task's. */
  readonly uid: number;
  /** Already counted under a task (the scan leaves it to its tree). */
  readonly tracked: (pid: number) => boolean;
}

/** One scan: every untracked process with PID 1 for a parent, of the daemon's user, working in a task folder. */
export async function scanStrays(deps: StrayScanDeps): Promise<StrayProcess[]> {
  if (deps.baseDirs.length === 0) return [];
  const rows = parseStrayPs(await deps.runPs(['-A', '-o', 'pid=,ppid=,uid=,lstart=']));
  const candidates = rows.filter((r) => r.ppid === 1 && r.uid === deps.uid && r.pid > 1 && !deps.tracked(r.pid));
  if (candidates.length === 0) return [];
  // A failed read is the scan's failure, not zero matches: it reaches the keeper, which logs it.
  const cwds = await deps.readCwds(candidates.map((r) => r.pid));
  const matched: Array<(typeof candidates)[number] & { cwd: string; ownerId: string; folder: string }> = [];
  for (const r of candidates) {
    const cwd = cwds.get(r.pid);
    if (!cwd) continue;
    const at = taskFolderOf(cwd, deps.baseDirs);
    if (at) matched.push({ ...r, cwd, ...at });
  }
  if (matched.length === 0) return [];
  // The folder was read for a pid, not a process: the start time read after it must be the one read before. A gone
  // pid still answers (ps exits 1 silently); a read that fails is the scan's failure, logged by the keeper.
  const after = parseStarts(await deps.runPs(['-o', 'pid=,lstart=', '-p', matched.map((m) => m.pid).join(',')]));
  return matched.filter((m) => after.get(m.pid) === m.startToken).map(({ uid: _uid, ...m }) => m);
}

/** The key a stray is kept under when no task the daemon knows ran in its folder. */
export function strayKey(ownerId: string, folder: string): string {
  return `stray:${ownerId}/${folder || '-'}`;
}

/** The folders tasks work under: `BASE_DIRECTORY` and its real path (macOS reports `/tmp/…` as `/private/tmp/…`). */
export function taskBaseDirs(baseDir: string, realpath: (p: string) => string = realpathSync): string[] {
  if (!baseDir) return [];
  let real = baseDir;
  try {
    real = realpath(baseDir);
  } catch {
    // Missing: the configured path alone (the config check already warned).
  }
  return [...new Set([baseDir, real])];
}
