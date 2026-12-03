/**
 * 2026-12-03 one-time pass: rotate every person's llmux client key once.
 *
 * Why: until this release `key` DMed anyone their llmux key, so people carry keys that run Claude Code / Codex on
 * their own machines through llmux. `key` now hands a key out only to people an admin turned on (default off). This
 * pass kills the keys already taken: every key this soma-work holds is rotated in place (same llmux id, so each
 * person's usage history and per-person metering continue), the new secret is stored for their soma-work work, and
 * nobody is sent one. A person an admin turns on gets the new key with `key`.
 *
 * What it rotates at the current llmux daemon (`planTenantKeyRotation`):
 *   - every key the store holds (`held`);
 *   - a known user's live key the store lost (`reclaim` — rotated by name, as issuance reclaims).
 * What it never rotates (listed as `untouched`, in the log and the marker): keys of no known user (another
 * soma-work's tenants, hand-issued keys — rotating them would cut that holder off), admin keys, revoked keys.
 *
 * Runs at boot in llmux mode, before Slack starts, so no turn is running on an old secret. Per DATA_DIR once: the
 * marker (`.llmux-tenant-keys-rotate-once-2026-12-03.json`) records who was rotated. A key llmux refused to rotate
 * keeps its old secret and is retried on the next boot (only the ones left), up to three boots; after three failures
 * in a row in one pass the rest wait for the next boot instead of holding up startup. llmux unreachable or not in
 * llmux mode: nothing is written, the next boot tries again. Never throws for llmux trouble; the marker holds only
 * user ids, key ids and names — no secret.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '@soma/common/atomic-write';
import { getAuthMode } from '../auth/auth-runtime';
import { planTenantKeyRotation, rotateTenantKey } from '../auth/llmux-tenant-keys';

/** Presence of this file with `done: true` in DATA_DIR = the pass is over. */
export const ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER = '.llmux-tenant-keys-rotate-once-2026-12-03.json';

/** Boots that may retry the keys llmux refused before the pass is closed with them listed as failed. */
const MAX_RUNS = 3;
/** Failures in a row that end one pass early (llmux went away): the rest wait for the next boot. */
const MAX_CONSECUTIVE_FAILURES = 3;

export interface LlmuxTenantKeysRotationMarker {
  version: 1;
  /** The pass is over: every key was handled, or {@link MAX_RUNS} boots tried. */
  done: boolean;
  /** Boots that ran the pass. */
  runs: number;
  /** When the last pass ran (ISO). */
  at: string;
  /** Users whose key was rotated (all passes). */
  rotated: string[];
  /** Users whose key an admin had revoked in llmux — left revoked. */
  revoked: string[];
  /** Users whose key still has its old secret (llmux refused, or not reached this pass). */
  failed: string[];
  /** llmux keys this pass does not rotate (see the module comment). */
  untouched: Array<{ id: string; name: string }>;
}

export type RotateLlmuxTenantKeysOutcome =
  /** Every key was handled. */
  | 'done'
  /** Some keys keep their old secret; the next boot retries them. */
  | 'partial'
  /** Some keys still keep their old secret after {@link MAX_RUNS} boots; the pass is closed. */
  | 'gave-up'
  | 'marker-present'
  | 'not-llmux'
  /** llmux could not be listed: nothing rotated, nothing written. */
  | 'llmux-unreachable';

export interface RotateLlmuxTenantKeysOnceParams {
  /** Directory the marker lives in (DATA_DIR). */
  dataDir: string;
  /** Every user this soma-work knows (the user settings store) — whose lost keys may be reclaimed. */
  knownUserIds: () => readonly string[];
  /** Name/email hints for a reclaimed key, as issuance uses. */
  profileOf: (userId: string) => { name?: string; email?: string };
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
    Array.isArray(m.untouched)
  );
}

/** The marker of the pass in `dataDir`, or `null` when it never ran (or the file is unreadable). Never throws. */
export function readLlmuxTenantKeysRotationMarker(dataDir: string): LlmuxTenantKeysRotationMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), 'utf8'));
    return isMarker(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])].sort();

export async function rotateLlmuxTenantKeysOnce(
  params: RotateLlmuxTenantKeysOnceParams,
): Promise<RotateLlmuxTenantKeysOnceResult> {
  const markerFile = path.join(params.dataDir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER);
  const empty = { rotated: [], revoked: [], failed: [], untouched: [], markerFile };
  const previous = readLlmuxTenantKeysRotationMarker(params.dataDir);
  if (previous?.done) return { outcome: 'marker-present', ...empty };
  if (getAuthMode() !== 'llmux') return { outcome: 'not-llmux', ...empty };

  const planned = await planTenantKeyRotation(new Set(params.knownUserIds()));
  if (!planned.ok) return { outcome: 'llmux-unreachable', ...empty, reason: planned.reason };

  const handled = new Set([...(previous?.rotated ?? []), ...(previous?.revoked ?? [])]);
  const targets = union(planned.plan.held, planned.plan.reclaim).filter((userId) => !handled.has(userId));

  const rotated: string[] = [];
  const revoked: string[] = [];
  const failed: string[] = [];
  let inARow = 0;
  for (const [i, userId] of targets.entries()) {
    if (inARow >= MAX_CONSECUTIVE_FAILURES) {
      // llmux stopped answering: the rest keep their old secret until the next boot.
      failed.push(...targets.slice(i));
      break;
    }
    const result = await rotateTenantKey(userId, params.profileOf(userId));
    if (result.ok) {
      rotated.push(userId);
      inARow = 0;
    } else if (result.reason === 'revoked') {
      revoked.push(userId);
      inARow = 0;
    } else {
      failed.push(userId);
      inARow += 1;
    }
  }

  const runs = (previous?.runs ?? 0) + 1;
  const outcome: RotateLlmuxTenantKeysOutcome = failed.length === 0 ? 'done' : runs >= MAX_RUNS ? 'gave-up' : 'partial';
  const marker: LlmuxTenantKeysRotationMarker = {
    version: 1,
    done: outcome !== 'partial',
    runs,
    at: (params.now ? params.now() : new Date()).toISOString(),
    rotated: union(previous?.rotated ?? [], rotated),
    revoked: union(previous?.revoked ?? [], revoked),
    failed: [...failed].sort(),
    untouched: planned.plan.untouched,
  };
  atomicWriteJson(markerFile, marker);
  return {
    outcome,
    rotated: marker.rotated,
    revoked: marker.revoked,
    failed: marker.failed,
    untouched: marker.untouched,
    markerFile,
  };
}
