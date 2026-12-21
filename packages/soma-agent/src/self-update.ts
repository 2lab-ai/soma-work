/**
 * RN-10a (#1675) — the node agent updates itself: the bundle the main host offers on the control connection
 * (`update {version, sha256, size}` — authenticated: the main side's own frame on the node's signed-in connection) is
 * fetched, checked and put in place here; the restart into it is `restart.ts`'s, the decision when (no turn live) the
 * agent's. Everything happens in the agent's own `bin/` — the agent home, closed to every node turn (the sandbox's
 * `denyRead` / `denyWrite` of the home, the main side's refusal of any path in it): a turn cannot plant a bundle.
 *
 *   1. the agent must run from its installed bundle (`<home>/bin/soma-agent.mjs`, a file, not a link) — a dev run is
 *      `not-installed`; and `bin/` must be the home's own (a real folder, not a link, the agent user's, writable by no
 *      one else, inside the home) — else `unsafe-folder` (review round 1 of #1678, F3). Checked again after the fetch,
 *      before the swap and right before the rename; when it fails late nothing more is written or removed through it
 *   2. `GET <main>/agent/bundle/<sha256>.mjs` (the installer's own route), at most `size` + 1 bytes
 *   3. size, then sha256, against the frame — in memory, before anything is written: `size-mismatch` · `hash-mismatch`
 *   4. written to `bin/soma-agent.next.mjs` (a fresh file — whatever was there, a planted link too, is removed first and
 *      the file made exclusively), fsynced, read back and hashed again: `write-failed`
 *   5. run once on this node's Node.js (`<node> soma-agent.next.mjs version` must print `soma-agent <version>`) — a
 *      bundle that cannot even load here is never put in place: `check-failed`
 *   6. the swap: the running file is hard-linked as `bin/soma-agent.prev.mjs` (its very bytes, untouched), the trial
 *      marker written, and `.next` renamed over `bin/soma-agent.mjs` — one rename: a reader sees the old file or the new
 *      one, never a part. A turn that comes before this point cancels the update (`cancelled` → `update-deferred`).
 *
 * The trial (`bin/update-trial.json`): every start of the new bundle counts one boot before anything else runs
 * (`bootGuard`). Past {@link TRIAL_MAX_BOOTS} starts, or {@link TRIAL_DEADLINE_MS} after the swap, without the main host
 * accepting it (`trialPassed`, at the first frame after hello), the previous bundle is renamed back and the failure is
 * kept (`bin/update-report.json`) for the agent to report once it is accepted again (`update-failed {reason: boot-failed}`).
 * A later bundle reads these two files as this one writes them: keep their shape.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isCliVersion,
  MAX_AGENT_BUNDLE_BYTES,
  type UpdateFailureReason,
  type UpdateFrame,
} from '@soma/remote-node/control-frames';

/** Starts of a new bundle that may go by without the main host accepting it; one more and it is rolled back. */
export const TRIAL_MAX_BOOTS = 3;
/** How long after the swap a new bundle has to reach the main host (ms) before it is rolled back. */
export const TRIAL_DEADLINE_MS = 5 * 60_000;
/** How long fetching a bundle may take (ms). */
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 120_000;
/** How long the new bundle's `version` may take (ms). */
export const UPDATE_CHECK_TIMEOUT_MS = 30_000;

export interface UpdatePaths {
  /** The agent home (`bin/` must be its own folder in it). */
  readonly home: string;
  readonly bin: string;
  /** What the service runs: `<home>/bin/soma-agent.mjs` (the installer's place). */
  readonly bundle: string;
  readonly next: string;
  readonly prev: string;
  readonly trial: string;
  readonly report: string;
}

export function updatePaths(home: string): UpdatePaths {
  const bin = path.join(home, 'bin');
  return {
    home,
    bin,
    bundle: path.join(bin, 'soma-agent.mjs'),
    next: path.join(bin, 'soma-agent.next.mjs'),
    prev: path.join(bin, 'soma-agent.prev.mjs'),
    trial: path.join(bin, 'update-trial.json'),
    report: path.join(bin, 'update-report.json'),
  };
}

export type UpdateOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: UpdateFailureReason | 'cancelled' };

export interface ApplyUpdateDeps {
  readonly paths: UpdatePaths;
  /** The file this agent runs from. */
  readonly running: string;
  /** The running bundle's sha256 and version: what a rollback puts back. */
  readonly runningSha256: string;
  readonly runningVersion: string;
  /** The main host's origin (the node's credentials). */
  readonly mainUrl: string;
  /** Fetch `url`: at most `maxBytes` of its body (a longer answer is cut there), stopped by `signal`. */
  readonly fetchBundle: (url: string, maxBytes: number, signal: AbortSignal) => Promise<Buffer>;
  /** Run the bundle at `file` with `version`; resolves with what it printed (or rejects). */
  readonly checkBundle: (file: string, signal: AbortSignal) => Promise<string>;
  readonly now?: () => number;
}

/** The trial marker: the bundle on trial and the one a rollback puts back. */
interface TrialMarker {
  readonly version: string;
  readonly sha256: string;
  readonly prevVersion: string;
  readonly prevSha256: string;
  readonly startedAt: number;
  readonly boots: number;
}

/** A failed update the main host has not been told of. */
export interface UpdateReport {
  readonly version: string;
  readonly sha256: string;
  readonly reason: UpdateFailureReason;
}

const SHA256 = /^[0-9a-f]{64}$/;

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * F3 — whether `bin/` is the agent home's own: a real folder (not a link), the agent user's, writable by no one else,
 * and in the home itself. Everything an update writes goes there; a node turn cannot reach it (the home is closed to
 * turns), and this keeps a link or a foreign folder from taking the writes elsewhere.
 */
export function binIsOwn(paths: UpdatePaths): boolean {
  try {
    const st = fs.lstatSync(paths.bin);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return fs.realpathSync(paths.bin) === path.join(fs.realpathSync(paths.home), 'bin');
  } catch {
    return false;
  }
}

/** The installed bundle is a plain file (not a link: the swap renames over it, `.prev` hard-links it). */
function bundleIsFile(paths: UpdatePaths): boolean {
  try {
    const st = fs.lstatSync(paths.bundle);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function sameFile(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/** Flush a folder's entries (a rename in it) to disk; a system that cannot is let be. */
function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Not every file system syncs a folder.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Write `data` to a fresh file at `file` (exclusive: never through what was there), fsynced. */
function writeFresh(file: string, data: Buffer | string, mode: number): void {
  fs.rmSync(file, { force: true });
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    mode,
  );
  try {
    const buf = typeof data === 'string' ? Buffer.from(data) : data;
    for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Write a small JSON file durably: a fresh temporary file, fsynced, renamed over `file`, the folder synced. */
function writeJsonDurable(file: string, value: unknown): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFresh(tmp, `${JSON.stringify(value)}\n`, 0o600);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  syncDir(path.dirname(file));
}

const cancelled: UpdateOutcome = { ok: false, reason: 'cancelled' };
/** F3 — `bin/` stopped being the home's own: nothing more is written or removed through it. */
const unsafe: UpdateOutcome = { ok: false, reason: 'unsafe-folder' };
const failed = (reason: UpdateFailureReason): UpdateOutcome => ({ ok: false, reason });

/** Fetch, check and put in place the offered bundle (see the module comment); the restart is the caller's. */
export async function applyUpdate(
  offer: UpdateFrame,
  signal: AbortSignal,
  deps: ApplyUpdateDeps,
): Promise<UpdateOutcome> {
  const { paths } = deps;
  if (!binIsOwn(paths)) return unsafe;
  if (!bundleIsFile(paths) || !sameFile(deps.running, paths.bundle)) return failed('not-installed');
  if (offer.size > MAX_AGENT_BUNDLE_BYTES) return failed('too-large');
  if (signal.aborted) return cancelled;
  let bytes: Buffer;
  try {
    bytes = await deps.fetchBundle(
      `${deps.mainUrl.replace(/\/+$/, '')}/agent/bundle/${offer.sha256}.mjs`,
      offer.size + 1,
      signal,
    );
  } catch {
    return signal.aborted ? cancelled : failed('download-failed');
  }
  if (signal.aborted) return cancelled;
  if (bytes.length !== offer.size) return failed('size-mismatch');
  if (sha256Of(bytes) !== offer.sha256) return failed('hash-mismatch');
  if (!binIsOwn(paths)) return unsafe;

  let mode = 0o644;
  try {
    mode = fs.statSync(paths.bundle).mode & 0o777;
    writeFresh(paths.next, bytes, mode);
    // What is on disk now is what was checked.
    if (sha256Of(fs.readFileSync(paths.next)) !== offer.sha256) throw new Error('the staged bundle reads back wrong');
  } catch {
    removeStaged(paths);
    return failed('write-failed');
  }
  let printed: string;
  try {
    printed = await deps.checkBundle(paths.next, signal);
  } catch {
    removeStaged(paths);
    return signal.aborted ? cancelled : failed('check-failed');
  }
  if (signal.aborted) {
    removeStaged(paths);
    return cancelled;
  }
  if (printed.trim() !== `soma-agent ${offer.version}`) {
    removeStaged(paths);
    return failed('check-failed');
  }

  // F3 — again right before anything of the swap: the check above ran while `bin/` could change.
  if (!binIsOwn(paths) || !bundleIsFile(paths)) return unsafe;
  // The swap — from here on there is no going back but a rollback.
  const prevTmp = path.join(paths.bin, `.soma-agent.prev.mjs-${randomBytes(6).toString('hex')}`);
  try {
    fs.linkSync(paths.bundle, prevTmp);
    fs.renameSync(prevTmp, paths.prev);
  } catch {
    fs.rmSync(prevTmp, { force: true });
    removeStaged(paths);
    return failed('write-failed');
  }
  const marker: TrialMarker = {
    version: offer.version,
    sha256: offer.sha256,
    prevVersion: deps.runningVersion,
    prevSha256: deps.runningSha256,
    startedAt: (deps.now ?? Date.now)(),
    boots: 0,
  };
  try {
    writeJsonDurable(paths.trial, marker);
    // F3 — and right before the rename that puts it in place.
    if (!binIsOwn(paths)) return unsafe;
    fs.renameSync(paths.next, paths.bundle);
  } catch {
    fs.rmSync(paths.trial, { force: true });
    removeStaged(paths);
    return failed('write-failed');
  }
  syncDir(paths.bin);
  return { ok: true };
}

function removeStaged(paths: UpdatePaths): void {
  try {
    fs.rmSync(paths.next, { force: true });
  } catch {
    // A folder planted there stays; the next update fails the same way, and nothing was replaced.
  }
}

// ── the trial ─────────────────────────────────────────────────────────────────────────────────────────────────────

function readTrial(paths: UpdatePaths): TrialMarker | undefined | 'damaged' {
  let text: string;
  try {
    text = fs.readFileSync(paths.trial, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'damaged';
  }
  try {
    const v = JSON.parse(text) as Partial<TrialMarker>;
    if (
      typeof v.version === 'string' &&
      isCliVersion(v.version) &&
      typeof v.sha256 === 'string' &&
      SHA256.test(v.sha256) &&
      typeof v.prevVersion === 'string' &&
      typeof v.prevSha256 === 'string' &&
      SHA256.test(v.prevSha256) &&
      typeof v.startedAt === 'number' &&
      Number.isFinite(v.startedAt) &&
      typeof v.boots === 'number' &&
      Number.isSafeInteger(v.boots) &&
      v.boots >= 0
    ) {
      return v as TrialMarker;
    }
  } catch {
    // Below.
  }
  return 'damaged';
}

function dropTrial(paths: UpdatePaths): void {
  try {
    fs.rmSync(paths.trial, { force: true });
  } catch {
    // Left for the next start, which drops it again.
  }
}

export type BootDecision =
  | { readonly kind: 'normal' }
  /** A start of a bundle on trial: it must reach the main host by `deadlineAt`. */
  | { readonly kind: 'trial'; readonly version: string; readonly deadlineAt: number }
  /** The bundle on trial failed: the previous one is back in place — restart into it. */
  | { readonly kind: 'rolled-back' };

/**
 * At the start of `run`, before anything else: count this start if the running bundle (`runningSha256`) is on trial,
 * and roll it back when its starts or its time are used up. Never throws.
 */
export function bootGuard(
  paths: UpdatePaths,
  runningSha256: string | undefined,
  options: { readonly now?: () => number; readonly maxBoots?: number; readonly deadlineMs?: number } = {},
): BootDecision {
  // F3 — nothing is counted, written or renamed through a `bin/` that is not the home's own.
  if (!binIsOwn(paths)) return { kind: 'normal' };
  const marker = readTrial(paths);
  if (marker === undefined) return { kind: 'normal' };
  if (marker === 'damaged' || marker.sha256 !== runningSha256) {
    // Damaged, or naming a bundle that is not the one running (the swap never happened, or a rollback already did).
    dropTrial(paths);
    return { kind: 'normal' };
  }
  const now = (options.now ?? Date.now)();
  const deadlineMs = options.deadlineMs ?? TRIAL_DEADLINE_MS;
  const boots = marker.boots + 1;
  if (boots > (options.maxBoots ?? TRIAL_MAX_BOOTS) || now - marker.startedAt > deadlineMs) {
    return rollback(paths, marker) ? { kind: 'rolled-back' } : { kind: 'normal' };
  }
  try {
    writeJsonDurable(paths.trial, { ...marker, boots });
  } catch {
    // Uncounted: the time limit still holds.
  }
  return { kind: 'trial', version: marker.version, deadlineAt: marker.startedAt + deadlineMs };
}

/** The main host accepted the bundle on trial (`runningSha256`): it stays. */
export function trialPassed(paths: UpdatePaths, runningSha256: string | undefined): void {
  if (!binIsOwn(paths)) return;
  const marker = readTrial(paths);
  if (marker !== undefined && (marker === 'damaged' || marker.sha256 === runningSha256)) dropTrial(paths);
}

/** The running bundle on trial did not reach the main host in time: put the previous one back. True when it did. */
export function rollbackTrial(paths: UpdatePaths, runningSha256: string | undefined): boolean {
  if (!binIsOwn(paths)) return false;
  const marker = readTrial(paths);
  if (marker === undefined || marker === 'damaged' || marker.sha256 !== runningSha256) return false;
  return rollback(paths, marker);
}

/** Rename the previous bundle back — only the very one the marker names — and keep the failure to report. */
function rollback(paths: UpdatePaths, marker: TrialMarker): boolean {
  let prev: Buffer;
  try {
    prev = fs.readFileSync(paths.prev);
  } catch {
    dropTrial(paths);
    return false;
  }
  if (sha256Of(prev) !== marker.prevSha256) {
    dropTrial(paths);
    return false;
  }
  try {
    writeJsonDurable(paths.report, { version: marker.version, sha256: marker.sha256, reason: 'boot-failed' });
  } catch {
    // The rollback matters more than its report: the main side sees the old version come back (`not-updated`).
  }
  try {
    fs.renameSync(paths.prev, paths.bundle);
  } catch {
    dropTrial(paths);
    return false;
  }
  syncDir(paths.bin);
  dropTrial(paths);
  return true;
}

/** RN-10a — put the previous bundle back after a restart into the new one could not be made (`restart-failed`). */
export function restorePrevious(paths: UpdatePaths, reason: UpdateFailureReason): boolean {
  if (!binIsOwn(paths)) return false;
  const marker = readTrial(paths);
  if (marker === undefined || marker === 'damaged') return false;
  const ok = rollback(paths, marker);
  if (ok) {
    try {
      writeJsonDurable(paths.report, { version: marker.version, sha256: marker.sha256, reason });
    } catch {
      // As above.
    }
  }
  return ok;
}

// ── the report ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The failed update not yet reported, or undefined (a damaged one is dropped). */
export function readUpdateReport(paths: UpdatePaths): UpdateReport | undefined {
  if (!binIsOwn(paths)) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(paths.report, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const v = JSON.parse(text) as Partial<UpdateReport>;
    if (
      typeof v.version === 'string' &&
      isCliVersion(v.version) &&
      typeof v.sha256 === 'string' &&
      typeof v.reason === 'string'
    ) {
      return { version: v.version, sha256: v.sha256, reason: v.reason as UpdateFailureReason };
    }
  } catch {
    // Below.
  }
  fs.rmSync(paths.report, { force: true });
  return undefined;
}

/** The report, removed as it is taken: sent once. */
export function takeUpdateReport(paths: UpdatePaths): UpdateReport | undefined {
  const report = readUpdateReport(paths);
  if (report) {
    try {
      fs.rmSync(paths.report, { force: true });
    } catch {
      return undefined; // Not sent rather than sent forever.
    }
  }
  return report;
}

// ── the real fetch and check ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Fetch a bundle over the main host's HTTPS: at most `maxBytes` of the body (a longer answer is cut — the size check
 * then refuses it), {@link UPDATE_DOWNLOAD_TIMEOUT_MS} at most, no redirects.
 */
export async function fetchBundle(
  url: string,
  maxBytes: number,
  signal: AbortSignal,
  doFetch: typeof fetch = fetch,
): Promise<Buffer> {
  const controller = new AbortController();
  const stop = () => controller.abort('update-cancelled');
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => controller.abort('timeout'), UPDATE_DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await doFetch(url, { signal: controller.signal, redirect: 'error' });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    return Buffer.concat(chunks).subarray(0, maxBytes);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

/** Run `<node> <file> version` (what `checkBundle` does for real); resolves with its output. */
export function checkBundleWith(
  execPath: string,
  env: Readonly<Record<string, string | undefined>>,
): (file: string, signal: AbortSignal) => Promise<string> {
  return (file, signal) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        execPath,
        [file, 'version'],
        {
          signal,
          timeout: UPDATE_CHECK_TIMEOUT_MS,
          maxBuffer: 64 * 1024,
          cwd: path.dirname(file),
          env: { ...(env.PATH ? { PATH: env.PATH } : {}), ...(env.HOME ? { HOME: env.HOME } : {}) },
        },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
      );
    });
}
