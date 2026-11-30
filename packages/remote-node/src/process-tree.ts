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

const ROW = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/;

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,lstart=,command='];

function parseTable(out: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of out.split('\n')) {
    const match = line.match(ROW);
    if (match) {
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        started: match[3].replace(/\s+/g, ' '),
        command: match[4] ?? '',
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

/** Reads each pid's environment through sysctl KERN_PROCARGS2 (macOS) and prints those that hold `name=value`. */
const DARWIN_MARKED = [
  'my $needle = shift;',
  'for my $p (@ARGV) {',
  '  my $mib = pack("i3", 1, 49, $p + 0); my $len = 1 << 20; my $size = pack("Q", $len); my $buf = "\\0" x $len;',
  '  next if syscall(202, $mib, 3, $buf, $size, 0, 0) != 0;',
  '  print "$p\n" if index(substr($buf, 0, unpack("Q", $size)), $needle) >= 0;',
  '}',
].join('\n');

/**
 * Same-user processes whose environment holds `name=value` (the turn marker a node gives its CLI): found wherever they
 * went — another session, another group. Linux reads `/proc/<pid>/environ`; macOS reads the environment through
 * sysctl, which the kernel withholds for Apple's own system programs (a marked `/bin/sleep` is not found there).
 * Throws {@link ProcessListError} when it cannot look, or past `timeoutMs`.
 */
export async function markedProcesses(
  name: string,
  value: string,
  timeoutMs = SESSION_LIST_TIMEOUT_MS,
): Promise<number[]> {
  const needle = `${name}=${value}`;
  if (process.platform === 'linux') {
    const out: number[] = [];
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let environ: string;
      try {
        environ = fs.readFileSync(`/proc/${entry}/environ`, 'latin1');
      } catch {
        continue; // Another user's, or gone.
      }
      if (`\0${environ}`.includes(`\0${needle}\0`)) out.push(Number(entry));
    }
    return out;
  }
  if (process.platform !== 'darwin') throw new ProcessListError(`environments are not readable on ${process.platform}`);
  const deadline = Date.now() + timeoutMs;
  const uid = process.getuid?.();
  const pids = (await run('ps', ['-A', '-o', 'pid=,uid='], timeoutMs))
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, owner]) => Number.isInteger(pid) && owner === uid && pid !== process.pid)
    .map(([pid]) => String(pid));
  const out = await run('perl', ['-e', DARWIN_MARKED, needle, ...pids], Math.max(deadline - Date.now(), 1));
  return out
    .split('\n')
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
}

let environmentsReadable = false;

/** Whether this node can read its own processes' environments (checked on itself once, then remembered). */
export function canReadEnvironments(): boolean {
  if (environmentsReadable) return true;
  try {
    if (process.platform === 'linux') {
      environmentsReadable = fs.readFileSync('/proc/self/environ', 'latin1').length > 0;
    } else if (process.platform === 'darwin') {
      const probe = `REMOTE_NODE_ENV_PROBE_${process.pid}`;
      const out = execFileSync('perl', ['-e', DARWIN_MARKED, 'PATH=', String(process.pid)], {
        encoding: 'utf8',
        timeout: SESSION_LIST_TIMEOUT_MS,
        env: { ...process.env, [probe]: '1' },
      });
      environmentsReadable = out.trim() === String(process.pid);
    }
  } catch {
    environmentsReadable = false;
  }
  return environmentsReadable;
}
