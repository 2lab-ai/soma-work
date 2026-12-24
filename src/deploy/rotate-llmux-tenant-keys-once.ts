/**
 * 2026-12-03 one-time pass: rotate every person's llmux client key once.
 *
 * Why: until this release `key` DMed anyone their llmux key, so people carry keys that run Claude Code / Codex on
 * their own machines through llmux. `key` now hands a key out only to people an admin turned on (default off). This
 * pass kills the keys already taken: every key this soma-work holds is rotated in place (same llmux id, so each
 * person's usage history and per-person metering continue), the new secret is stored for their soma-work work, and
 * nobody is sent one. A person an admin turns on gets the new key with `key`.
 *
 * What it rotates at the current llmux daemon (`planTenantKeyRotation`): every key the store holds, by stored id.
 * What it never rotates: every other live llmux key — another soma-work's tenants (a dev and a prod bot in one
 * workspace name their keys alike, so a name is no proof of ownership), hand-issued keys, a second key under a held
 * user's name — listed as `untouched` in the log, the marker and the Claude Code 키 tab; admin and revoked keys.
 *
 * Runs at boot, before Slack starts, so no turn is running on an old secret. Per DATA_DIR once: the
 * marker (`.llmux-tenant-keys-rotate-once-2026-12-03-r2.json`, round 2 — see the constant) records who was rotated. A key llmux refused to rotate
 * keeps its old secret, is reported through `onResult` (the daemon marks the person's switch-off pending, so the tab
 * offers 다시 교체), and is retried on the next boot (only the ones left) — three tries per person, people never tried
 * first. After three failures in a row in one pass the rest wait for the next boot instead of holding up startup;
 * their tries are not counted, so nobody untried is written off. llmux unreachable: nothing is written, the next boot
 * tries again. A marker that exists but cannot be read skips the pass (never rotates everyone again). Never throws
 * for llmux trouble; the marker holds only user ids, key ids and names — no secret.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '@soma/common/atomic-write';
import {
  describeHeldTenantKeyUsage,
  describeTenantKey,
  type HeldTenantKeyUsage,
  planTenantKeyRotation,
  rotateTenantKey,
} from '../auth/llmux-tenant-keys';
import { Logger } from '../logger';

const logger = new Logger('RotateLlmuxTenantKeysOnce');

/**
 * Presence of this file with `done: true` in DATA_DIR = the pass is over.
 *
 * Round 2 (`-r2`): round 1 (`.llmux-tenant-keys-rotate-once-2026-12-03.json`) ran on some hosts while the key was
 * still in the sessions' environment (#1581, fixed by #1592), so a key it rotated could have been printed from a
 * session and taken. A new marker makes every host run the pass once more, after #1592; the round-1 file stays as
 * history and is no longer read.
 */
export const ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER = '.llmux-tenant-keys-rotate-once-2026-12-03-r2.json';

/** Tries per person before the pass stops retrying their key (it stays pending on the tab for a manual retry). */
const MAX_ATTEMPTS = 3;
/** Failures in a row that end one pass early (llmux went away): the rest wait for the next boot. */
const MAX_CONSECUTIVE_FAILURES = 3;

export interface LlmuxTenantKeysRotationMarker {
  version: 1;
  /** The pass is over: every held key was handled, or tried {@link MAX_ATTEMPTS} times. */
  done: boolean;
  /** Boots that ran the pass. */
  runs: number;
  /** When the last pass ran (ISO). */
  at: string;
  /** Users whose key was rotated (all passes). */
  rotated: string[];
  /** Users whose key an admin had revoked in llmux — left revoked. */
  revoked: string[];
  /** Users whose key is not done: llmux refused, the new secret could not be saved, or not reached this pass. */
  failed: string[];
  /** Tries so far per user whose key is not handled yet — a pass cut short does not count for people it never tried. */
  attempts?: Record<string, number>;
  /** llmux keys this pass does not rotate (see the module comment). */
  untouched: Array<{ id: string; name: string }>;
  /**
   * How the held keys were used just before the first run of this pass rotated them — counts only, printed by the
   * deploy's Verify step. `null`: llmux had no usage view, did not answer, or sent a held key's count in another shape. Later runs keep the first run's value.
   */
  usageBefore?: HeldTenantKeyUsage | null;
}

export type RotateLlmuxTenantKeysOutcome =
  /** Every key was handled. */
  | 'done'
  /** Some keys keep their old secret; the next boot retries them. */
  | 'partial'
  /** Some keys still keep their old secret after {@link MAX_ATTEMPTS} tries each; the pass is closed. */
  | 'gave-up'
  | 'marker-present'
  /** The marker exists but cannot be read: the pass is skipped rather than run again for everyone. */
  | 'marker-unreadable'
  /** llmux could not be listed: nothing rotated, nothing written. */
  | 'llmux-unreachable';

export interface RotateLlmuxTenantKeysOnceParams {
  /** Directory the marker lives in (DATA_DIR). */
  dataDir: string;
  /** Name/email hints, as issuance uses (a key llmux no longer has is re-issued under them). */
  profileOf: (userId: string) => { name?: string; email?: string };
  /** Each tried person's result — the daemon keeps a failed person's switch-off pending (retry on the tab). */
  onResult?: (userId: string, result: 'rotated' | 'revoked' | 'failed') => void;
  /** Injected clock for deterministic marker timestamps in tests. */
  now?: () => Date;
}

export interface RotateLlmuxTenantKeysOnceResult {
  outcome: RotateLlmuxTenantKeysOutcome;
  rotated: string[];
  revoked: string[];
  failed: string[];
  untouched: Array<{ id: string; name: string }>;
  markerFile: string;
  reason?: string;
}

function isMarker(value: unknown): value is LlmuxTenantKeysRotationMarker {
  const m = value as LlmuxTenantKeysRotationMarker | null;
  return (
    !!m &&
    m.version === 1 &&
    typeof m.done === 'boolean' &&
    typeof m.runs === 'number' &&
    Array.isArray(m.rotated) &&
    Array.isArray(m.revoked) &&
    Array.isArray(m.failed) &&
    Array.isArray(m.untouched) &&
    (m.attempts === undefined ||
      (typeof m.attempts === 'object' &&
        m.attempts !== null &&
        Object.values(m.attempts).every((n) => Number.isInteger(n) && n >= 0))) &&
    (m.usageBefore === undefined || m.usageBefore === null || typeof m.usageBefore === 'object')
  );
}

type MarkerRead =
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'ok'; marker: LlmuxTenantKeysRotationMarker };

function readMarker(dataDir: string): MarkerRead {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dataDir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable' };
  }
  try {
    const parsed = JSON.parse(text);
    return isMarker(parsed) ? { state: 'ok', marker: parsed } : { state: 'unreadable' };
  } catch {
    return { state: 'unreadable' };
  }
}

/** Whether the marker exists but cannot be read — the pass is then skipped (the tab says so). Never throws. */
export function isLlmuxTenantKeysRotationMarkerUnreadable(dataDir: string): boolean {
  return readMarker(dataDir).state === 'unreadable';
}

/** The marker of the pass in `dataDir`, or `null` when it never ran or cannot be read. Never throws. */
export function readLlmuxTenantKeysRotationMarker(dataDir: string): LlmuxTenantKeysRotationMarker | null {
  const read = readMarker(dataDir);
  return read.state === 'ok' ? read.marker : null;
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])].sort();

export async function rotateLlmuxTenantKeysOnce(
  params: RotateLlmuxTenantKeysOnceParams,
): Promise<RotateLlmuxTenantKeysOnceResult> {
  const markerFile = path.join(params.dataDir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER);
  const empty = { rotated: [], revoked: [], failed: [], untouched: [], markerFile };
  const read = readMarker(params.dataDir);
  if (read.state === 'unreadable') return { outcome: 'marker-unreadable', ...empty };
  const previous = read.state === 'ok' ? read.marker : null;
  if (previous?.done) return { outcome: 'marker-present', ...empty };

  const planned = await planTenantKeyRotation();
  if (!planned.ok) return { outcome: 'llmux-unreachable', ...empty, reason: planned.reason };
  // Before anything is rotated, so the counts are the use of the keys this pass replaces — once, on the first run.
  const usageBefore =
    previous && previous.usageBefore !== undefined ? previous.usageBefore : await describeHeldTenantKeyUsage();

  const handled = new Set([...(previous?.rotated ?? []), ...(previous?.revoked ?? [])]);
  const attempts: Record<string, number> = { ...(previous?.attempts ?? {}) };
  const triesOf = (userId: string): number => attempts[userId] ?? 0;
  // People never tried go first, so a few keys llmux keeps refusing never block everyone behind them.
  const targets = planned.plan.held
    .filter((userId) => !handled.has(userId) && triesOf(userId) < MAX_ATTEMPTS)
    .sort((a, b) => triesOf(a) - triesOf(b) || a.localeCompare(b));

  const rotated: string[] = [];
  const revoked: string[] = [];
  const failed: string[] = [];
  const runs = (previous?.runs ?? 0) + 1;
  const now = (): Date => (params.now ? params.now() : new Date());
  // People the planner skipped for using up their tries stay listed as failed.
  const exhausted = planned.plan.held.filter((userId) => !handled.has(userId) && triesOf(userId) >= MAX_ATTEMPTS);

  // Written after every person (a crash mid-pass keeps what was done) and once more at the end.
  const save = (done: boolean, stillFailing: readonly string[]): LlmuxTenantKeysRotationMarker => {
    const marker: LlmuxTenantKeysRotationMarker = {
      version: 1,
      done,
      runs,
      at: now().toISOString(),
      rotated: union(previous?.rotated ?? [], rotated),
      revoked: union(previous?.revoked ?? [], revoked),
      failed: [...stillFailing].sort(),
      attempts,
      untouched: planned.plan.untouched,
      usageBefore,
    };
    atomicWriteJson(markerFile, marker);
    return marker;
  };
  const report = (userId: string, kind: 'rotated' | 'revoked' | 'failed'): void => {
    try {
      params.onResult?.(userId, kind);
    } catch (err) {
      // The caller's bookkeeping must not stop the pass — but it must not vanish either.
      logger.warn('llmux key rotation: recording the result failed', { userId, kind, error: (err as Error).message });
    }
  };

  // A key rotated after the last pass (다시 교체 on the tab, `key rotate`) is already new: rotating it again would
  // kill a key someone may have just been handed.
  const lastPassAt = previous ? Date.parse(previous.at) : Number.NaN;
  let inARow = 0;
  let cutShort = false;
  for (const [i, userId] of targets.entries()) {
    if (inARow >= MAX_CONSECUTIVE_FAILURES) {
      // llmux stopped answering: the rest keep their old secret until the next boot.
      failed.push(...targets.slice(i));
      cutShort = true;
      break;
    }
    const rotatedAtMs = describeTenantKey(userId)?.rotatedAtMs;
    let kind: 'rotated' | 'revoked' | 'failed';
    if (Number.isFinite(lastPassAt) && rotatedAtMs !== undefined && rotatedAtMs > lastPassAt) {
      kind = 'rotated';
    } else {
      const result = await rotateTenantKey(userId, params.profileOf(userId));
      if (!result.ok) kind = result.reason === 'revoked' ? 'revoked' : 'failed';
      // A new secret that was not saved is lost at the next restart: that boot has to rotate this key again.
      else kind = result.lease.unsaved ? 'failed' : 'rotated';
    }
    if (kind === 'rotated') rotated.push(userId);
    else if (kind === 'revoked') revoked.push(userId);
    else failed.push(userId);
    if (kind === 'failed') attempts[userId] = triesOf(userId) + 1;
    else delete attempts[userId];
    inARow = kind === 'failed' ? inARow + 1 : 0;
    save(false, [...new Set([...failed, ...exhausted])]);
    report(userId, kind);
  }

  const stillFailing = [...new Set([...failed, ...exhausted])];
  // Closed only when nobody is left to try: every remaining failure has used up its tries.
  const anyLeft = stillFailing.some((userId) => triesOf(userId) < MAX_ATTEMPTS);
  const outcome: RotateLlmuxTenantKeysOutcome =
    stillFailing.length === 0 ? 'done' : anyLeft || cutShort ? 'partial' : 'gave-up';
  const marker = save(outcome !== 'partial', stillFailing);
  return {
    outcome,
    rotated: marker.rotated,
    revoked: marker.revoked,
    failed: marker.failed,
    untouched: marker.untouched,
    markerFile,
  };
}
