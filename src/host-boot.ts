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
import { atomicWriteJson } from '@soma/common/atomic-write';
import * as fs from 'fs';
import { Logger } from './logger';

export const HOST_BOOT_FILENAME = 'host-boot.json';

/** Boot times this far apart are the same boot: `now - uptime` moves with clock steps (NTP at boot). */
export const HOST_BOOT_TOLERANCE_MS = 30_000;

const logger = new Logger('HostBoot');

/** The host's boot time (ms since the epoch), from its uptime. */
export function currentHostBootMs(now: number = Date.now(), uptimeSeconds: number = os.uptime()): number {
  return Math.round(now - uptimeSeconds * 1000);
}

/** The boot time the previous process recorded, or undefined (none, unreadable, malformed). */
export function readRecordedHostBoot(dataDir: string): number | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, HOST_BOOT_FILENAME), 'utf-8')) as { bootMs?: unknown };
    return typeof raw?.bootMs === 'number' && Number.isFinite(raw.bootMs) ? raw.bootMs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * At process start: read the previous process's record, then write this host's boot time. Returns whether the host
 * booted since that process started — `false` when there is no record to compare (a first start, or a host that ran
 * a release from before this file): unknown is not a reboot.
 */
export function noteHostBoot(dataDir: string, bootMs: number = currentHostBootMs()): boolean {
  const previous = readRecordedHostBoot(dataDir);
  try {
    atomicWriteJson(path.join(dataDir, HOST_BOOT_FILENAME), { bootMs, recordedAt: Date.now() });
  } catch (error) {
    // The next start compares with an older record (or none): at worst it misses one reboot.
    logger.warn('Host boot time could not be recorded', { error: (error as Error)?.message ?? String(error) });
  }
  return previous !== undefined && Math.abs(bootMs - previous) > HOST_BOOT_TOLERANCE_MS;
}
