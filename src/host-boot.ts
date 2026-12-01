/**
 * Did the host boot again since the previous bot process started? (2026-12-01)
 *
 * A dev host panicked from parallel builds its sessions ran; after each reboot the bot came back and resumed the
 * same sessions, and the builds panicked it again. A process that ends without its graceful shutdown on a host
 * that stays up (a socket-watchdog exit, an uncaught exception, a supervisor SIGKILL) does not start that loop, and
 * those restarts keep resuming. Only an unclean end across a host boot holds the sessions for a person.
 *
 * Each process records the host's boot time in `DATA_DIR/host-boot.json` at start, after reading the one the
 * previous process left. A different boot time means the host booted in between.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteJson, loadJsonWithBackup } from '@soma/common/atomic-write';
import { Logger } from './logger';

export const HOST_BOOT_FILENAME = 'host-boot.json';

/** Boot times this far apart are the same boot: `now - uptime` moves with clock steps (NTP at boot). */
export const HOST_BOOT_TOLERANCE_MS = 30_000;

const logger = new Logger('HostBoot');

/** The host's boot time (ms since the epoch), from its uptime. */
export function currentHostBootMs(now: number = Date.now(), uptimeSeconds: number = os.uptime()): number {
  return Math.round(now - uptimeSeconds * 1000);
}

interface HostBootRecord {
  bootMs: number;
  /**
   * This boot found a reboot and has not yet made its holds durable (`settleHostBootRecovery`). A start that dies
   * before then — a preflight failure, a SIGKILL — leaves it set, and the supervisor's next start on the same boot
   * still reads the reboot: otherwise it compared against this boot and resumed the pre-panic sessions.
   */
  pendingRecovery?: boolean;
}

function validateRecord(value: unknown): HostBootRecord {
  const raw = value as { bootMs?: unknown; pendingRecovery?: unknown } | null;
  if (typeof raw?.bootMs !== 'number' || !Number.isFinite(raw.bootMs)) throw new Error('bootMs is not a number');
  return { bootMs: raw.bootMs, ...(raw.pendingRecovery === true ? { pendingRecovery: true } : {}) };
}

/** The record (or its `.bak`); `'none'` when neither file exists; `'unreadable'` when one exists and neither parses. */
function readRecord(dataDir: string): HostBootRecord | 'none' | 'unreadable' {
  try {
    return loadJsonWithBackup(path.join(dataDir, HOST_BOOT_FILENAME), validateRecord) ?? 'none';
  } catch (error) {
    logger.warn('Host boot record unreadable — this start counts as a reboot', {
      error: (error as Error)?.message ?? String(error),
    });
    return 'unreadable';
  }
}

function writeRecord(dataDir: string, record: HostBootRecord): void {
  try {
    atomicWriteJson(path.join(dataDir, HOST_BOOT_FILENAME), { ...record, recordedAt: Date.now() }, { backup: true });
  } catch (error) {
    // The next start compares with an older record (or none): at worst it misses one reboot.
    logger.warn('Host boot time could not be recorded', { error: (error as Error)?.message ?? String(error) });
  }
}

/** The boot time the previous process recorded, or undefined (none, unreadable). */
export function readRecordedHostBoot(dataDir: string): number | undefined {
  const record = readRecord(dataDir);
  return typeof record === 'object' ? record.bootMs : undefined;
}

/**
 * At process start: read the previous process's record, then write this host's boot time. Returns whether the host
 * booted since that process started — or an earlier start on this boot found it so and has not settled
 * (`pendingRecovery`). `false` when there is no record at all (a first start, or a host that ran a release from
 * before this file). A record that exists but cannot be read, nor its `.bak`, counts as a reboot: a damaged record
 * falls on the hold side, not the resume side.
 */
export function noteHostBoot(dataDir: string, bootMs: number = currentHostBootMs()): boolean {
  const previous = readRecord(dataDir);
  const rebooted =
    previous === 'unreadable' ||
    (previous !== 'none' &&
      (Math.abs(bootMs - previous.bootMs) > HOST_BOOT_TOLERANCE_MS || previous.pendingRecovery === true));
  writeRecord(dataDir, { bootMs, ...(rebooted ? { pendingRecovery: true } : {}) });
  return rebooted;
}

/**
 * The boot's recovery passes ran and saved what they held: a later start on this boot is an ordinary restart again.
 * Without this call `noteHostBoot` keeps reading the reboot.
 */
export function settleHostBootRecovery(dataDir: string): void {
  const record = readRecord(dataDir);
  if (typeof record === 'object' && record.pendingRecovery) writeRecord(dataDir, { bootMs: record.bootMs });
}
