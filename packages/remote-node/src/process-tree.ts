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

/**
 * The Perl a macOS node runs: Apple's own, by absolute path. It is built with `syscall`, which the session and
 * environment reads need; a Perl found first on PATH (Homebrew's, say) may be built without it and fail with "The
 * syscall function is unimplemented".
 */
export const DARWIN_PERL = '/usr/bin/perl';

/** `getsid` on macOS (`ps` shows the session as 0 there), through {@link DARWIN_PERL}. */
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
 * Linux reads `/proc/<pid>/stat`; macOS asks the kernel through `getsid` (run by `perl`, default {@link DARWIN_PERL}).
 * Throws {@link ProcessListError} when the
 * sessions cannot be read or the listing takes longer than `timeoutMs` — never an empty answer it is not sure of.
 */
export async function sessionMembers(
  sid: number,
  timeoutMs = SESSION_LIST_TIMEOUT_MS,
  perl: string = DARWIN_PERL,
): Promise<number[]> {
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
  const out = await run(perl, ['-e', DARWIN_GETSID, ...pids], remaining);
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
  'for my $p (@ARGV) {',
  '  my $mib = pack("i3", 1, 49, $p + 0); my $size = pack("Q", 0);',
  // First ask the kernel how much it will return, then read exactly that (plus room for a late change).
  '  if (syscall(202, $mib, 3, 0, $size, 0, 0) != 0) { print "$p ERR ", ($! + 0), "\\n"; next; }',
  '  my $len = unpack("Q", $size) + 4096; $size = pack("Q", $len); my $buf = "\\0" x $len;',
  '  if (syscall(202, $mib, 3, $buf, $size, 0, 0) != 0) { print "$p ERR ", ($! + 0), "\\n"; next; }',
  '  print "$p OK ", unpack("H*", substr($buf, 0, unpack("Q", $size))), "\\n";',
  '}',
].join('\n');

/**
 * A KERN_PROCARGS2 buffer, parsed exactly: argc, the executable path and its NUL padding, then exactly argc
 * NUL-terminated arguments (an empty one included), then environment strings up to the first empty one.
 */
export function parseProcArgs(buf: Buffer): { exec: string; env: string[] } {
  if (buf.length < 4) return { exec: '', env: [] };
  const argc = buf.readInt32LE(0);
  let pos = 4;
  const next = () => {
    const end = buf.indexOf(0, pos);
    const value = buf.subarray(pos, end === -1 ? buf.length : end).toString('utf8');
    pos = end === -1 ? buf.length : end + 1;
    return value;
  };
  const exec = next();
  while (pos < buf.length && buf[pos] === 0) pos += 1;
  for (let i = 0; i < argc && pos < buf.length; i += 1) next();
  const env: string[] = [];
  while (pos < buf.length) {
    const value = next();
    if (value === '') break;
    env.push(value);
  }
  return { exec, env };
}

/** One scan line (`HAS`, `NO`, `NOENV <exec>`, `ERR <errno>`) from the Perl helper's `OK <hex>` / `ERR` line. */
function darwinScanLine(line: string, needle: string): string {
  const match = line.match(/^(\d+) OK ([0-9a-f]*)$/);
  if (!match) return line;
  const { exec, env } = parseProcArgs(Buffer.from(match[2], 'hex'));
  if (env.length === 0) return `${match[1]} NOENV ${exec}`;
  return `${match[1]} ${env.includes(needle) ? 'HAS' : 'NO'}`;
}

/** Where Apple's own programs live (SIP-protected): the kernel withholds their environment. */
const SYSTEM_PROGRAM = /^\/(bin|sbin|usr\/bin|usr\/sbin|usr\/libexec|System)\//;

/**
 * An executable inside an app bundle: under an `Applications` folder (`/Applications`, `~/Applications`) in a
 * `.app/Contents/`, or anywhere in a `.app/Contents/MacOS/`. Such a process whose parent is launchd is one the user
 * launched (from the Dock, Finder, Spotlight); a hardened app hides its environment, so it cannot be told apart by it.
 */
const APP_BUNDLE_PROGRAM = /(?:^|\/)Applications\/.*\.app\/Contents\/|\.app\/Contents\/MacOS\//;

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
 * an Apple program (SIP path), an app bundle whose parent is launchd (the user launched it — macOS only), one started
 * before the turn (`since`, ms), or one with a live parent other than launchd (it was not orphaned by the turn's CLI).
 * Any other unreadable one — a same-user orphan started during the turn — makes the scan incomplete: throws
 * {@link ProcessListError}.
 */
export function classifyEnvironmentScan(
  lines: readonly string[],
  rows: readonly ScanRow[],
  options: { readonly uid: number | undefined; readonly since: number; readonly platform?: 'darwin' | 'linux' },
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
    // Apple's programs and apps the user launched are macOS exceptions only: on Linux neither is excused.
    const executable = (match[2] === 'NOENV' && match[3]) || row.path || '';
    if ((options.platform ?? 'darwin') === 'darwin') {
      if (SYSTEM_PROGRAM.test(executable)) continue;
      // An app whose parent is launchd was launched by the user; one with another live parent is skipped below anyway.
      if (APP_BUNDLE_PROGRAM.test(executable)) continue;
    }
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
 * sysctl, run by `perl` (default {@link DARWIN_PERL}; see {@link classifyEnvironmentScan} for what an unreadable one
 * means). `since` is when the turn's CLI started (ms). Throws {@link ProcessListError} when it cannot look, the scan is incomplete, or past `timeoutMs`.
 */
export async function markedProcesses(
  name: string,
  value: string,
  options: { readonly since?: number; readonly timeoutMs?: number; readonly perl?: string } = {},
): Promise<number[]> {
  const needle = `${name}=${value}`;
  const timeoutMs = options.timeoutMs ?? SESSION_LIST_TIMEOUT_MS;
  const uid = process.getuid?.();
  if (process.platform === 'linux') {
    const bootSeconds = Number(fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)$/m)?.[1] ?? 0);
    const rows: ScanRow[] = [];
    const lines: string[] = [];
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let stat: string;
      let owner: number;
      try {
        stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        owner = fs.statSync(`/proc/${entry}`).uid;
      } catch {
        continue; // Gone.
      }
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // Field 22 of stat is the start time in clock ticks after boot (USER_HZ is 100 on every Linux we run on).
      const startedMs = (bootSeconds + Number(fields[19]) / 100) * 1_000;
      rows.push({
        pid: Number(entry),
        ppid: Number(fields[1]),
        uid: owner,
        state: fields[0],
        started: new Date(startedMs).toString(),
      });
      try {
        const environ = fs.readFileSync(`/proc/${entry}/environ`, 'latin1');
        lines.push(`${entry} ${`\0${environ}`.includes(`\0${needle}\0`) ? 'HAS' : 'NO'}`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        lines.push(`${entry} ERR ${code === 'ENOENT' || code === 'ESRCH' ? 3 : 13}`);
      }
    }
    return classifyEnvironmentScan(lines, rows, { uid, since: options.since ?? 0, platform: 'linux' });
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
    const out = await run(
      options.perl ?? DARWIN_PERL,
      ['-e', DARWIN_MARKED, ...pids],
      Math.max(deadline - Date.now(), 1),
    );
    const lines = out.split('\n').map((line) => darwinScanLine(line, needle));
    try {
      return classifyEnvironmentScan(lines, rows, { uid, since: options.since ?? 0, platform: 'darwin' });
    } catch (error) {
      if (attempt >= 3 || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** Probes that passed, by Perl (`linux` for /proc): a success is remembered, a failure is checked again next time. */
const inspectable = new Set<string>();

/** What a failed probe run said: the first line of its stderr, else its error code or message. */
function probeFailure(error: unknown): string {
  const { stderr, code, message } = error as { stderr?: string; code?: string; message?: string };
  const said = String(stderr ?? '')
    .split('\n')
    .find((line) => line.trim() !== '');
  return said?.trim() ?? code ?? String(message ?? error).split('\n')[0];
}

/** One probe run of `perl -e script <this pid>`, its stderr kept out of the node's own. */
function probeRun(perl: string, script: string): string {
  return execFileSync(perl, ['-e', script, String(process.pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: SESSION_LIST_TIMEOUT_MS,
    maxBuffer: 1 << 26,
    env: { ...process.env, LC_ALL: 'C' },
  }).trim();
}

/**
 * Why this node cannot read its processes' sessions and environments, or undefined when it can — found by running
 * the reads on this very process, not by finding a program on PATH. macOS: `perl` (default {@link DARWIN_PERL})
 * must answer getsid with a session id, and sysctl KERN_PROCARGS2 with r=0 and a buffer that parses. Whether this
 * process shows its environment (a hardened-runtime node does not) is a per-process matter the scan judges, never a
 * reason to refuse the node. Linux: /proc must show this process's stat and environment.
 */
export function processInspectionProblem(perl: string = DARWIN_PERL): string | undefined {
  const key = process.platform === 'darwin' ? perl : process.platform;
  if (inspectable.has(key)) return undefined;
  if (process.platform === 'linux') {
    try {
      fs.readFileSync('/proc/self/stat', 'utf8');
      if (fs.readFileSync('/proc/self/environ', 'latin1').length === 0) return '/proc/self/environ is empty';
    } catch (error) {
      return `/proc is not readable: ${probeFailure(error)}`;
    }
  } else if (process.platform === 'darwin') {
    let sid: string;
    try {
      sid = probeRun(perl, DARWIN_GETSID);
    } catch (error) {
      return `getsid through ${perl} failed: ${probeFailure(error)}`;
    }
    if (!new RegExp(`^${process.pid} \\d+$`).test(sid)) {
      return `getsid through ${perl} gave no session id for this process`;
    }
    let scan: string;
    try {
      scan = probeRun(perl, DARWIN_MARKED);
    } catch (error) {
      return `sysctl KERN_PROCARGS2 through ${perl} failed: ${probeFailure(error)}`;
    }
    const refused = scan.match(new RegExp(`^${process.pid} ERR (\\d+)$`));
    if (refused) return `sysctl KERN_PROCARGS2 through ${perl} answered errno ${refused[1]} for this process`;
    const answer = scan.match(new RegExp(`^${process.pid} OK ((?:[0-9a-f]{2})+)$`));
    if (!answer) return `sysctl KERN_PROCARGS2 through ${perl} did not parse for this process: ${scan.slice(0, 80)}`;
    if (parseProcArgs(Buffer.from(answer[1], 'hex')).exec === '') {
      return `sysctl KERN_PROCARGS2 through ${perl} did not parse for this process: no executable path`;
    }
  } else {
    return `processes cannot be inspected on ${process.platform}`;
  }
  inspectable.add(key);
  return undefined;
}
