/**
 * 2026-12-01 — did the host boot since the previous bot process started? Only an unclean end across a host boot
 * holds the sessions for a person (src/host-boot.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  currentHostBootMs,
  HOST_BOOT_FILENAME,
  HOST_BOOT_TOLERANCE_MS,
  noteHostBoot,
  settleHostBootRecovery,
} from '../host-boot';

// The atomic writer refuses a symlinked path component (macOS `/tmp`): the real path, as a DATA_DIR is.
const DIR = path.join(fs.realpathSync('/tmp'), 'soma-work-host-boot-test');
const BOOT = Date.parse('2026-12-01T13:13:00Z');
const recorded = () => JSON.parse(fs.readFileSync(path.join(DIR, HOST_BOOT_FILENAME), 'utf8')).bootMs;

beforeEach(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
});
afterEach(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe('host boot time across bot processes', () => {
  it('is now minus uptime', () => {
    expect(currentHostBootMs(BOOT + 41_000, 41)).toBe(BOOT);
  });

  it('a first start (no record) is not a reboot, and records this boot', () => {
    expect(noteHostBoot(DIR, BOOT)).toBe(false);
    expect(recorded()).toBe(BOOT);
  });

  it('a restart on the same boot is not a reboot, within the clock tolerance', () => {
    noteHostBoot(DIR, BOOT);
    expect(noteHostBoot(DIR, BOOT + HOST_BOOT_TOLERANCE_MS)).toBe(false);
  });

  it('a later boot is a reboot, and once settled the new boot is the one the next start compares with', () => {
    noteHostBoot(DIR, BOOT);
    const next = BOOT + 60 * 60_000;
    expect(noteHostBoot(DIR, next)).toBe(true);
    settleHostBootRecovery(DIR);
    expect(recorded()).toBe(next);
    expect(noteHostBoot(DIR, next)).toBe(false);
  });

  it('a reboot stays pending until the boot settles it: a start that dies first leaves the next one holding too', () => {
    noteHostBoot(DIR, BOOT);
    const next = BOOT + 60 * 60_000;
    expect(noteHostBoot(DIR, next)).toBe(true);
    // That start died (preflight, SIGKILL) before its holds were saved: the supervisor's next start, same boot.
    expect(noteHostBoot(DIR, next)).toBe(true);
    settleHostBootRecovery(DIR);
    expect(noteHostBoot(DIR, next)).toBe(false);
  });

  it('a damaged record falls back to its .bak', () => {
    noteHostBoot(DIR, BOOT);
    noteHostBoot(DIR, BOOT); // the second write keeps the first as .bak
    fs.writeFileSync(path.join(DIR, HOST_BOOT_FILENAME), '{not json');
    expect(noteHostBoot(DIR, BOOT)).toBe(false);
  });

  it('a record that exists but neither it nor its .bak can be read counts as a reboot (the hold side)', () => {
    fs.writeFileSync(path.join(DIR, HOST_BOOT_FILENAME), '{not json');
    expect(noteHostBoot(DIR, BOOT)).toBe(true);
    expect(recorded()).toBe(BOOT);
  });
});
