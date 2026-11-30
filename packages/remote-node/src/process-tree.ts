/**
 * The process tree under a CLI on the node (macOS and Linux): read from `ps`, so children that moved to a process
 * group or session of their own are still found while their parent link holds. Used to end everything a CLI started,
 * and by the tests to prove nothing is left.
 */
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  /** `ps` state; one starting with `Z` is a zombie — already gone for cleanup purposes. */
  readonly state: string;
  /** When the process started (`ps` lstart): with the pid, its identity — an exec keeps it, a reused pid does not. */
  readonly started: string;
  readonly command: string;
}

/** `ps` could not be run or read: without it a CLI's escaped children cannot be found. */
export class ProcessListError extends Error {
  constructor(cause: string) {
    super(`cannot list processes with ps: ${cause}`);
    this.name = 'ProcessListError';
  }
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/;

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,stat=,lstart=,command='];

function parseTable(out: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of out.split('\n')) {
    const match = line.match(ROW);
    if (match) {
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        state: match[3],
        started: match[4].replace(/\s+/g, ' '),
        command: match[5] ?? '',
      });
    }
  }
  if (rows.length === 0) throw new ProcessListError('no rows in its output');
  return rows;
}

/** Every process the node can see, with its parent, start time and command line. Throws {@link ProcessListError}. */
export function processTable(): ProcessRow[] {
  let out: string;
  try {
    out = execFileSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: 'C' } });
  } catch (error) {
    throw new ProcessListError((error as Error).message);
  }
  return parseTable(out);
}

/** {@link processTable} without blocking the event loop (other channels keep flowing while `ps` runs). */
export function processTableAsync(): Promise<ProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      PS_ARGS,
      { encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: 'C' } },
      (error, out) => {
        if (error) {
          reject(new ProcessListError(error.message));
          return;
        }
        try {
          resolve(parseTable(out));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

/** The descendants of `rootPid` (not itself), parents before children. */
export function descendantPids(rootPid: number, table: readonly ProcessRow[] = processTable()): number[] {
  const children = new Map<number, number[]>();
  for (const row of table) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const out: number[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** Whether `pid` runs: exists and is not a zombie waiting to be reaped. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  try {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return state !== '' && !state.startsWith('Z');
  } catch {
    // ps exits non-zero for a pid it cannot find: gone between the two checks.
    return false;
  }
}

/** Signal each pid, ignoring the ones already gone. */
export function signalPids(pids: Iterable<number>, signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone already (ESRCH), or not ours to signal.
    }
  }
}

/** Signal a whole process group (`pgid` = the leader's pid), ignoring a group that is already empty. */
export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') return;
  try {
    process.kill(-pgid, signal);
  } catch {
    // No member left.
  }
}

/** How long one session listing may take before it counts as failed (ms). */
export const SESSION_LIST_TIMEOUT_MS = 10_000;

/** `getsid` on macOS (Perl ships with every macOS; `ps` shows the session as 0 there). */
const DARWIN_GETSID = 'for my $p (@ARGV) { my $s = syscall(310, $p + 0); print "$p $s\\n" if $s >= 0 }';

function run(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', maxBuffer: 1 << 26, timeout: timeoutMs, env: { ...process.env, LC_ALL: 'C' } },
      (error, out) => (error ? reject(new ProcessListError(`${command}: ${error.message}`)) : resolve(out)),
    );
  });
}

/**
 * Every live process whose session ID is `sid` (a CLI started with setsid leads its own session, so `sid` is its pid).
 * Linux reads `/proc/<pid>/stat`; macOS asks the kernel through `getsid`. Throws {@link ProcessListError} when the
 * sessions cannot be read or the listing takes longer than `timeoutMs` — never an empty answer it is not sure of.
 */
export async function sessionMembers(sid: number, timeoutMs = SESSION_LIST_TIMEOUT_MS): Promise<number[]> {
  if (process.platform === 'linux') {
    const members: number[] = [];
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try {
        stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      } catch {
        continue; // Gone between the listing and the read.
      }
      // After the command name in parentheses: state ppid pgrp session …
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[3]) === sid && fields[0] !== 'Z') members.push(Number(entry));
    }
    return members;
  }
  if (process.platform !== 'darwin') throw new ProcessListError(`session ids are not readable on ${process.platform}`);
  const deadline = Date.now() + timeoutMs;
  const pids = (await run('ps', ['-A', '-o', 'pid=,stat='], timeoutMs))
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, state]) => /^\d+$/.test(pid ?? '') && !(state ?? '').startsWith('Z'))
    .map(([pid]) => pid as string);
  const remaining = Math.max(deadline - Date.now(), 1);
  const out = await run('perl', ['-e', DARWIN_GETSID, ...pids], remaining);
  return out
    .split('\n')
    .map((line) => line.split(' ').map(Number))
    .filter(([pid, session]) => Number.isInteger(pid) && session === sid)
    .map(([pid]) => pid as number);
}

/**
 * Reads each pid's environment through sysctl KERN_PROCARGS2 (macOS) and prints one line per pid: `HAS` (the
 * environment holds the needle), `NO`, `NOENV <executable>` (the kernel returned no environment — it withholds it for
 * Apple's own programs and for hardened apps), or `ERR <errno>`.
 */
const DARWIN_MARKED = [
  'my $needle = shift;',
  'for my $p (@ARGV) {',
  '  my $mib = pack("i3", 1, 49, $p + 0); my $len = 1 << 20; my $size = pack("Q", $len); my $buf = "\\0" x $len;',
  '  if (syscall(202, $mib, 3, $buf, $size, 0, 0) != 0) { print "$p ERR ", ($! + 0), "\\n"; next; }',
  '  my $data = substr($buf, 0, unpack("Q", $size)); my $argc = unpack("i", $data);',
  '  my @parts = grep { length } split /\\0+/, substr($data, 4);',
  '  my @env = grep { /=/ } @parts[(1 + $argc) .. $#parts];',
  '  if (!@env) { print "$p NOENV ", ($parts[0] // ""), "\\n"; next; }',
  '  print "$p ", ((grep { $_ eq $needle } @env) ? "HAS" : "NO"), "\\n";',
  '}',
].join('\n');

/** Where Apple's own programs live (SIP-protected): the kernel withholds their environment. */
const SYSTEM_PROGRAM = /^\/(bin|sbin|usr\/bin|usr\/sbin|usr\/libexec|System)\//;

export interface ScanRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly state: string;
  readonly started: string;
  /** The executable's path, when known (`ps` comm). */
  readonly path?: string;
}

/**
 * Which pids hold the marker, from the macOS scan's lines. Skipped: a pid gone since the listing (ESRCH or no row),
 * another user's, a zombie. A process whose environment could not be read is skipped only when it cannot be the turn's:
 * an Apple program (SIP path), one started before the turn (`since`, ms), or one with a live parent other than launchd
 * (it was not orphaned by the turn's CLI). Any other unreadable one — a same-user orphan started during the turn —
 * makes the scan incomplete: throws {@link ProcessListError}.
 */
export function classifyEnvironmentScan(
  lines: readonly string[],
  rows: readonly ScanRow[],
  options: { readonly uid: number | undefined; readonly since: number },
): number[] {
  const marked: number[] = [];
  for (const line of lines) {
    const match = line.match(/^(\d+) (HAS|NO|NOENV|ERR)(?: (.*))?$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const row = rows.find((r) => r.pid === pid);
    if (!row || row.uid !== options.uid || row.state.startsWith('Z')) continue;
    if (match[2] === 'HAS') marked.push(pid);
    if (match[2] === 'HAS' || match[2] === 'NO') continue;
    if (match[2] === 'ERR' && match[3] === '3') continue; // ESRCH: gone.
    if (SYSTEM_PROGRAM.test((match[2] === 'NOENV' && match[3]) || row.path || '')) continue;
    if (Date.parse(row.started) < options.since - 1_000 || row.ppid !== 1) continue;
    throw new ProcessListError(
      `scan incomplete: the environment of pid ${pid} (same user, orphaned during the turn) is unreadable`,
    );
  }
  return marked;
}

/**
 * Same-user processes whose environment holds `name=value` (the turn marker a node gives its CLI): found wherever they
 * went — another session, another group. Linux reads `/proc/<pid>/environ`; macOS reads the environment through
 * sysctl (see {@link classifyEnvironmentScan} for what an unreadable one means). `since` is when the turn's CLI started
 * (ms). Throws {@link ProcessListError} when it cannot look, the scan is incomplete, or past `timeoutMs`.
 */
export async function markedProcesses(
  name: string,
  value: string,
  options: { readonly since?: number; readonly timeoutMs?: number } = {},
): Promise<number[]> {
  const needle = `${name}=${value}`;
  const timeoutMs = options.timeoutMs ?? SESSION_LIST_TIMEOUT_MS;
  const uid = process.getuid?.();
  if (process.platform === 'linux') {
    const out: number[] = [];
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let stat: string;
      try {
        stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      } catch {
        continue; // Gone.
      }
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') continue;
      let environ: string;
      try {
        environ = fs.readFileSync(`/proc/${entry}/environ`, 'latin1');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ESRCH') continue;
        let owner: number | undefined;
        try {
          owner = fs.statSync(`/proc/${entry}`).uid;
        } catch {
          continue;
        }
        if (owner !== uid || Number(fields[1]) !== 1) continue;
        throw new ProcessListError(
          `scan incomplete: the environment of pid ${entry} (same user, orphaned) is unreadable`,
        );
      }
      if (`\0${environ}`.includes(`\0${needle}\0`)) out.push(Number(entry));
    }
    return out;
  }
  if (process.platform !== 'darwin') throw new ProcessListError(`environments are not readable on ${process.platform}`);
  const deadline = Date.now() + timeoutMs;
  // A short-lived process (an XPC helper, a process on its way out) can look unreadable for a moment: an incomplete
  // scan is taken again; one that stays incomplete is.
  for (let attempt = 1; ; attempt += 1) {
    const rows: ScanRow[] = [];
    const listing = await run(
      'ps',
      ['-A', '-o', 'pid=,ppid=,uid=,stat=,lstart=,comm='],
      Math.max(deadline - Date.now(), 1),
    );
    for (const line of listing.split('\n')) {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/);
      if (match) {
        rows.push({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          uid: Number(match[3]),
          state: match[4],
          started: match[5].replace(/\s+/g, ' '),
          path: match[6],
        });
      }
    }
    const pids = rows
      .filter((r) => r.uid === uid && r.pid !== process.pid && !r.state.startsWith('Z'))
      .map((r) => String(r.pid));
    const out = await run('perl', ['-e', DARWIN_MARKED, needle, ...pids], Math.max(deadline - Date.now(), 1));
    try {
      return classifyEnvironmentScan(out.split('\n'), rows, { uid, since: options.since ?? 0 });
    } catch (error) {
      if (attempt >= 3 || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

let environmentsReadable = false;

/** Whether this node can read its own processes' environments (checked on itself once, then remembered). */
export function canReadEnvironments(): boolean {
  if (environmentsReadable) return true;
  try {
    if (process.platform === 'linux') {
      environmentsReadable = fs.readFileSync('/proc/self/environ', 'latin1').length > 0;
    } else if (process.platform === 'darwin') {
      const child = execFileSync('perl', ['-e', DARWIN_MARKED, 'REMOTE_NODE_ENV_PROBE=1', String(process.pid)], {
        encoding: 'utf8',
        timeout: SESSION_LIST_TIMEOUT_MS,
      });
      // The probe reads this very process: any answer but a withheld environment (NOENV) or an error will do.
      environmentsReadable = child.trim() === `${process.pid} HAS` || child.trim() === `${process.pid} NO`;
    }
  } catch {
    environmentsReadable = false;
  }
  return environmentsReadable;
}
