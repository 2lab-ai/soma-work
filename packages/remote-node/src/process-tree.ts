/**
 * The process tree under a CLI on the node (macOS and Linux): read from `ps`, so children that moved to a process
 * group or session of their own are still found while their parent link holds. Used to end everything a CLI started,
 * and by the tests to prove nothing is left.
 */
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { posix } from 'node:path';

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  /** `ps` state; one starting with `Z` is a zombie — already gone for cleanup purposes. */
  readonly state: string;
  /**
   * When the process started (`ps` lstart, in UTC: whoever reads it later may run in another time zone): with the pid, its
   * identity — an exec keeps it, a reused pid does not. (To the second: a pid is given again only once the counter has
   * gone round, on macOS after 99,999 processes, and so many do not start within one second.)
   */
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

/** A marker scan that could not judge every process: the pids it did find marked (`found`) are still the turn's. */
export class IncompleteScanError extends ProcessListError {
  constructor(
    cause: string,
    readonly found: readonly number[],
  ) {
    super(cause);
    this.name = 'IncompleteScanError';
  }
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/;

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,stat=,lstart=,command='];
const PS_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC' });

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
    out = execFileSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 1 << 26, env: PS_ENV() });
  } catch (error) {
    throw new ProcessListError((error as Error).message);
  }
  return parseTable(out);
}

/** The PATH values whose `ps` gave the listing (a success is not checked again). */
const listable = new Set<string>();

/**
 * #1545 (b) — why this node cannot take the process listing its cleanup needs (`ps` with exactly the arguments the
 * cleanup uses, its output parsed), or undefined when it can. A `ps` on PATH is not enough: one that refuses those
 * arguments or prints something else would leave the cleanup blind after the CLI started. Run before the node takes
 * work; a success is remembered per PATH.
 */
export function processListingProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = env.PATH ?? '';
  if (listable.has(key)) return undefined;
  let out: string;
  try {
    out = execFileSync('ps', PS_ARGS, {
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      timeout: SESSION_LIST_TIMEOUT_MS,
      env: { ...env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return `ps ${PS_ARGS.join(' ')} failed: ${((error as Error).message ?? String(error)).split('\n')[0]}`;
  }
  try {
    const rows = parseTable(out);
    if (!rows.some((row) => row.pid === process.pid)) return 'ps did not list this very process';
  } catch (error) {
    return `ps gave no process listing it could read: ${(error as Error).message}`;
  }
  listable.add(key);
  return undefined;
}

/**
 * {@link processTable} without blocking the event loop (other channels keep flowing while `ps` runs). One that does not
 * answer in time is ended and counts as a failed look: a sweep waits for it, and only one sweep runs at a time.
 */
export function processTableAsync(timeoutMs = SESSION_LIST_TIMEOUT_MS): Promise<ProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      PS_ARGS,
      {
        encoding: 'utf8',
        maxBuffer: 1 << 26,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: PS_ENV(),
      },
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
      {
        encoding: 'utf8',
        maxBuffer: 1 << 26,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: { ...process.env, LC_ALL: 'C' },
      },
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

/**
 * What a KERN_PROCARGS2 buffer says about the marker `needle` (`NAME=value`): `HAS` when the exact string is anywhere
 * after the executable path — an argument or the environment, as its own NUL-delimited string — whatever argc says (an
 * empty argv[0] cannot be told from the padding, so a walk by argc can take the marker for an argument); otherwise
 * `NOENV` when the kernel withheld the environment, `NO` when it did not.
 */
export function procArgsVerdict(buf: Buffer, needle: string): { exec: string; verdict: 'HAS' | 'NO' | 'NOENV' } {
  const { exec, env } = parseProcArgs(buf);
  const afterExec = buf.length < 4 ? -1 : buf.indexOf(0, 4);
  if (afterExec !== -1) {
    const rest = Buffer.concat([buf.subarray(afterExec), Buffer.from([0])]);
    if (rest.indexOf(Buffer.from(`\0${needle}\0`)) !== -1) return { exec, verdict: 'HAS' };
  }
  return { exec, verdict: env.length === 0 ? 'NOENV' : 'NO' };
}

/** One scan line (`HAS`, `NO`, `NOENV <exec>`, `ERR <errno>`) from the Perl helper's `OK <hex>` / `ERR` line. */
function darwinScanLine(line: string, needle: string): string {
  const match = line.match(/^(\d+) OK ([0-9a-f]*)$/);
  if (!match) return line;
  const { exec, verdict } = procArgsVerdict(Buffer.from(match[2], 'hex'), needle);
  return verdict === 'NOENV' ? `${match[1]} NOENV ${exec}` : `${match[1]} ${verdict}`;
}

/**
 * Where Apple's own programs live (SIP-protected, sealed): the kernel withholds their environment. Not
 * `/System/Volumes/Data` — the writable volume behind `/Users`, `/Applications` and the rest.
 */
const SYSTEM_PROGRAM = /^\/(?:(?:bin|sbin|usr\/bin|usr\/sbin|usr\/libexec)\/|System\/(?!Volumes\/Data\/))/;

/**
 * The app bundle an executable is the program of — `<bundle>.app/Contents/MacOS/<name>`, the innermost such bundle —
 * when that bundle lies under `/Applications`, `/System/Applications` or `~/Applications` (`home`); else undefined.
 * The path is normalised first (`/Applications/../tmp/X.app` is not under `/Applications`).
 */
export function appBundleOf(executable: string, home: string): string | undefined {
  const bundle = posix.normalize(executable).match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/)?.[1];
  if (!bundle) return undefined;
  const roots = ['/Applications/', '/System/Applications/', `${home.replace(/\/+$/, '')}/Applications/`];
  return roots.some((root) => bundle.startsWith(root)) ? bundle : undefined;
}

/** How long one bundle's signature check may take (ms): a big app's sealed resources take a while to hash. */
const APP_VERIFY_TIMEOUT_MS = 60_000;

/**
 * Whether an app bundle's signature holds now: `codesign --verify --strict` on the bundle (its seal over every resource
 * and program) against `requirement` — by default a certificate chain to Apple's CA (`anchor apple generic`: an Apple,
 * App Store or Developer ID app). A signed binary copied into a made-up `X.app` fails the seal; that bundle re-signed
 * ad hoc fails the anchor. Run each time it is asked (the exception is rare): no verdict is kept, so a bundle changed
 * after a check is judged as it is.
 */
export function isTrustedAppBundle(
  bundle: string,
  requirement = 'anchor apple generic',
  options: {
    /** #1545 (b) — stop the check (the scan's deadline passed): the verifier is killed, the answer is false. */
    readonly signal?: AbortSignal;
    /** The verifier program (default Apple's `/usr/bin/codesign`; tests stand one in). */
    readonly program?: string;
  } = {},
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (options.signal?.aborted) {
      resolve(false);
      return;
    }
    const child = execFile(
      options.program ?? '/usr/bin/codesign',
      ['--verify', '--strict', `-R=${requirement}`, bundle],
      { timeout: APP_VERIFY_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (error) => resolve(!error),
    );
    // Stopped: the verifier is SIGKILLed (execFile's own `signal` option sends SIGTERM, which a program may ignore —
    // review of #1564), and the answer is false.
    options.signal?.addEventListener(
      'abort',
      () => {
        child.kill('SIGKILL');
        resolve(false);
      },
      { once: true },
    );
  });
}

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
 * one started before the turn (`since`, ms), one with a live parent other than launchd (it was not orphaned by the
 * turn's CLI), an Apple program (SIP path), or the program of an app bundle in an Applications folder whose signature
 * `trustedApp` verified (the user launched it — macOS only). Any other unreadable one — a same-user orphan started
 * during the turn — makes the scan incomplete, and so does a malformed record: throws {@link IncompleteScanError},
 * which carries the pids found marked. A path with a control character (a newline) excuses nothing.
 */
export function classifyEnvironmentScan(
  lines: readonly string[],
  rows: readonly ScanRow[],
  options: {
    readonly uid: number | undefined;
    readonly since: number;
    readonly platform?: 'darwin' | 'linux';
    /** The user's home, for `~/Applications` (default `os.homedir()`). */
    readonly home?: string;
    /** Whether an app bundle's signature was verified (see {@link isTrustedAppBundle}); none is without it. */
    readonly trustedApp?: (bundle: string) => boolean;
  },
): number[] {
  const marked: number[] = [];
  let incomplete: string | undefined;
  for (const line of lines) {
    if (line === '') continue;
    // A record is read whole: a NOENV path may carry a newline (it is not trusted for any exception then).
    const match = line.match(/^(\d+) (?:(HAS|NO)|NOENV(?: ([\s\S]*))?|ERR (\d+))$/);
    if (!match) {
      incomplete ??= `scan incomplete: malformed scan record ${JSON.stringify(line.slice(0, 80))}`;
      continue;
    }
    const pid = Number(match[1]);
    const row = rows.find((r) => r.pid === pid);
    if (!row || row.uid !== options.uid || row.state.startsWith('Z')) continue;
    if (match[2] === 'HAS') marked.push(pid);
    if (match[2] !== undefined) continue;
    if (match[4] === '3') continue; // ESRCH: gone.
    if (Date.parse(row.started) < options.since - 1_000 || row.ppid !== 1) continue;
    // Apple's programs and apps the user launched are macOS exceptions only: on Linux neither is excused.
    if ((options.platform ?? 'darwin') === 'darwin') {
      const raw = (match[4] === undefined ? match[3] : row.path) ?? '';
      // A path with a control character (a newline) could be made to look like anything: it excuses nothing.
      const control = [...raw].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
      const executable = raw === '' || control ? '' : posix.normalize(raw);
      if (SYSTEM_PROGRAM.test(executable)) continue;
      // An orphan (parent launchd) that is the program of a signed app in an Applications folder: the user launched it.
      const bundle = appBundleOf(executable, options.home ?? os.homedir());
      if (bundle && options.trustedApp?.(bundle)) continue;
    }
    incomplete ??= `scan incomplete: the environment of pid ${pid} (same user, orphaned during the turn) is unreadable`;
  }
  if (incomplete) throw new IncompleteScanError(incomplete, marked);
  return marked;
}

/**
 * The app bundles, among the unreadable same-user orphans started during the turn, whose signature verifies (see
 * {@link isTrustedAppBundle}) before `deadline` — a check still running then counts as not verified for this scan, and
 * (#1545 b) is stopped: its verifier is killed rather than left running past the scan.
 */
export async function verifiedAppBundles(
  lines: readonly string[],
  rows: readonly ScanRow[],
  options: {
    readonly uid: number | undefined;
    readonly since: number;
    readonly home: string;
    readonly deadline: number;
    /** The verifier program (default Apple's `codesign`; tests stand one in). */
    readonly verifier?: string;
  },
): Promise<Set<string>> {
  const bundles = new Set<string>();
  for (const line of lines) {
    const match = line.match(/^(\d+) (NOENV|ERR)(?: (.*))?$/);
    if (!match || (match[2] === 'ERR' && match[3] === '3')) continue;
    const row = rows.find((r) => r.pid === Number(match[1]));
    if (!row || row.uid !== options.uid || row.ppid !== 1 || Date.parse(row.started) < options.since - 1_000) continue;
    const bundle = appBundleOf((match[2] === 'NOENV' && match[3]) || row.path || '', options.home);
    if (bundle) bundles.add(bundle);
  }
  const trusted = new Set<string>();
  await Promise.all(
    [...bundles].map(async (bundle) => {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort('verify-timeout'), Math.max(options.deadline - Date.now(), 1));
      try {
        const verified = await isTrustedAppBundle(bundle, undefined, {
          signal: stop.signal,
          ...(options.verifier ? { program: options.verifier } : {}),
        });
        if (verified && !stop.signal.aborted) trusted.add(bundle);
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return trusted;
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
    const since = options.since ?? 0;
    const home = os.homedir();
    const trusted = await verifiedAppBundles(lines, rows, { uid, since, home, deadline });
    try {
      return classifyEnvironmentScan(lines, rows, {
        uid,
        since,
        platform: 'darwin',
        home,
        trustedApp: (bundle) => trusted.has(bundle),
      });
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
