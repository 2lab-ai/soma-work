/**
 * The process tree under a CLI on the node (macOS and Linux): read from `ps`, so children that moved to a process
 * group or session of their own are still found while their parent link holds. Used to end everything a CLI started,
 * and by the tests to prove nothing is left.
 */
import { execFile, execFileSync } from 'node:child_process';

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
