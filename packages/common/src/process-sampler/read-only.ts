/**
 * The fixed read-only programs a sample runs (`ps`, `vm_stat`, `lsof`) and Linux's finer CPU time — one way to run them
 * for the main host's monitor (`src/process-monitor`) and a node agent's turn processes (RN-6, #1537).
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import type { RunCommand } from './node-capacity';
import type { ReadCpuSeconds, RunPs } from './tree-sampler';

const PS_TIMEOUT_MS = 4_000;
const PS_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Run a fixed read-only binary (`ps`, `vm_stat`) with `LC_ALL=C` so column
 * formats do not change with the locale. ps exits 1 with no message when one of
 * the `-p` pids is gone; its stdout still lists the others, so that case
 * resolves. Exit 1 with a message on stderr rejects.
 */
export const runReadOnly: RunCommand = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' } },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        // ps exits 1, silently, when a -p pid is gone (the others still print). Exit 1 with a message on stderr is a
        // real failure (a bad option, a refused read), never an empty selection.
        if ((error as { code?: unknown }).code === 1 && typeof stdout === 'string' && !String(stderr ?? '').trim()) {
          return resolve(stdout);
        }
        // The output so far travels with the failure: a reader whose tool exits 1 for one gone pid (lsof) keeps the
        // others' rows.
        reject(Object.assign(error, { stdout, stderr }));
      },
    );
  });

/** `ps` with these arguments, read-only (`runReadOnly`). */
export const runPs: RunPs = (args) => runReadOnly('ps', args);

/** Linux kernel clock ticks per second (`getconf CLK_TCK`): 100 on every mainstream build. */
const LINUX_CLK_TCK = 100;

/** `/proc/<pid>/stat` → utime + stime in seconds. The command name sits in parentheses and may hold spaces. */
export function parseProcStatCpuSeconds(stat: string, clkTck = LINUX_CLK_TCK): number | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const f = stat.slice(close + 2).split(' ');
  // After ")": state(0) ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime(11) stime(12)
  const utime = Number(f[11]);
  const stime = Number(f[12]);
  return Number.isFinite(utime) && Number.isFinite(stime) ? (utime + stime) / clkTck : null;
}

/** Linux CPU seconds per pid from `/proc/<pid>/stat` ticks (ps `time` there has whole-second resolution). */
export const readLinuxCpuSeconds: ReadCpuSeconds = async (pids) => {
  const out = new Map<number, number>();
  await Promise.all(
    pids.map(async (pid) => {
      try {
        const v = parseProcStatCpuSeconds(await fs.readFile(`/proc/${pid}/stat`, 'utf8'));
        if (v !== null) out.set(pid, v);
      } catch {
        // Gone, or not readable: ps time stands.
      }
    }),
  );
  return out;
};
