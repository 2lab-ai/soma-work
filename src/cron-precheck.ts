/**
 * Cron precheck — a cheap host-side script a SCHEDULED fire runs before it starts a session: exit 0 fires, exit 1
 * skips quietly, anything else (another exit, a timeout, a spawn error, a bad config, the feature switched off, a
 * path outside the host's precheck dir) fails closed — a broken precheck must not turn into a session every few
 * minutes. Never throws: every failure is an outcome.
 *
 * Containment: the script runs only when its realpath is inside the realpath of `SOMA_CRON_PRECHECK_DIR` (the host's
 * choice; unset = feature off). It runs without a shell, in its own directory, with only PATH and HOME — no Slack or
 * model credentials — in a process group of its own, which a timeout kills whole. `spawn`, not `execFile`: execFile
 * does not pass `detached` on, so it cannot give the script its own group.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { CronPrecheck } from 'somalib/cron/cron-storage';
import { getCronPrecheckEnv } from './config';

const PRECHECK_DEFAULT_TIMEOUT_MS = 20_000;
const PRECHECK_MAX_TIMEOUT_MS = 120_000;
/** How much of the script's stderr a failure reason quotes. */
const STDERR_TAIL_CHARS = 200;
/**
 * After the script exits, how long to wait for its stderr to drain. A process the script left behind can hold the
 * pipe open for as long as it lives; the outcome does not wait for it.
 */
const DRAIN_GRACE_MS = 500;

export type CronPrecheckOutcome = { kind: 'fire' } | { kind: 'skip' } | { kind: 'error'; reason: string };

/** Validate a stored precheck (the jobs file is hand-edited on the host) and apply the timeout default and cap. */
export function parseCronPrecheck(
  raw: unknown,
): { ok: true; precheck: Required<CronPrecheck> } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'precheck must be an object' };
  }
  const { path: file, args, timeoutMs } = raw as Record<string, unknown>;
  if (typeof file !== 'string' || file === '') return { ok: false, reason: 'precheck.path must be a non-empty string' };
  if (!path.isAbsolute(file)) return { ok: false, reason: `precheck.path must be absolute (got "${file}")` };
  if (args !== undefined && !(Array.isArray(args) && args.every((a) => typeof a === 'string'))) {
    return { ok: false, reason: 'precheck.args must be an array of strings' };
  }
  if (timeoutMs !== undefined && !(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    return { ok: false, reason: 'precheck.timeoutMs must be a positive number of milliseconds' };
  }
  return {
    ok: true,
    precheck: {
      path: file,
      args: (args as string[] | undefined) ?? [],
      timeoutMs: Math.min(
        Math.ceil((timeoutMs as number | undefined) ?? PRECHECK_DEFAULT_TIMEOUT_MS),
        PRECHECK_MAX_TIMEOUT_MS,
      ),
    },
  };
}

/** The script's real path when it may run: inside the allowed dir after symlinks, a regular file, executable. */
async function resolveAllowed(
  file: string,
  allowedDir: string,
): Promise<{ ok: true; real: string } | { ok: false; reason: string }> {
  if (!path.isAbsolute(allowedDir)) return { ok: false, reason: 'SOMA_CRON_PRECHECK_DIR must be an absolute path' };
  let realDir: string;
  try {
    realDir = await fs.realpath(allowedDir);
  } catch {
    return { ok: false, reason: `SOMA_CRON_PRECHECK_DIR (${allowedDir}) does not exist` };
  }
  let real: string;
  try {
    real = await fs.realpath(file);
  } catch {
    return { ok: false, reason: `${file} does not exist` };
  }
  const rel = path.relative(realDir, real);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, reason: `${file} resolves to ${real}, outside SOMA_CRON_PRECHECK_DIR` };
  }
  try {
    if (!(await fs.stat(real)).isFile()) return { ok: false, reason: `${real} is not a regular file` };
    await fs.access(real, fsConstants.X_OK);
  } catch {
    return { ok: false, reason: `${real} is not executable` };
  }
  return { ok: true, real };
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function execute(real: string, args: string[], timeoutMs: number): Promise<CronPrecheckOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stderr = '';
    const done = (outcome: CronPrecheckOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    let child: ChildProcess;
    try {
      child = spawn(real, args, {
        cwd: path.dirname(real),
        env: getCronPrecheckEnv(),
        shell: false,
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      done({ kind: 'error', reason: `could not start: ${(error as Error)?.message}` });
      return;
    }

    timer = setTimeout(() => {
      killGroup(child);
      done({ kind: 'error', reason: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf-8')).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (error) => done({ kind: 'error', reason: `could not start: ${error.message}` }));
    child.on('exit', (code, signal) => {
      if (code === 0 || code === 1) {
        done({ kind: code === 0 ? 'fire' : 'skip' });
        return;
      }
      const failed = () => {
        const tail = stderr.trim();
        done({
          kind: 'error',
          reason: `${code !== null ? `exit ${code}` : `killed by ${signal}`}${tail ? `: ${tail}` : ''}`,
        });
      };
      // 'exit' can come before the last stderr chunk; 'close' comes after it, unless a leftover process holds the pipe.
      child.once('close', failed);
      setTimeout(failed, DRAIN_GRACE_MS).unref();
    });
  });
}

/**
 * Run a job's precheck. `allowedDir` is `SOMA_CRON_PRECHECK_DIR` (undefined = the feature is off: nothing runs).
 */
export async function runCronPrecheck(raw: unknown, allowedDir: string | undefined): Promise<CronPrecheckOutcome> {
  try {
    if (!allowedDir) return { kind: 'error', reason: 'SOMA_CRON_PRECHECK_DIR is not set — cron prechecks are off' };
    const parsed = parseCronPrecheck(raw);
    if (!parsed.ok) return { kind: 'error', reason: parsed.reason };
    const allowed = await resolveAllowed(parsed.precheck.path, allowedDir);
    if (!allowed.ok) return { kind: 'error', reason: allowed.reason };
    return await execute(allowed.real, parsed.precheck.args, parsed.precheck.timeoutMs);
  } catch (error) {
    return { kind: 'error', reason: `precheck crashed: ${(error as Error)?.message}` };
  }
}
