/**
 * The llmux credential a model call made on behalf of a Slack user carries.
 *
 * In llmux auth mode every SDK call made for a user — their turns AND the side
 * calls around them (workflow classification, goal eval, the guardian, titles,
 * summaries, memory edits) — authenticates with that user's own issued key, so
 * llmux meters it under their tenant instead of the shared key (`local`).
 *
 * `null` means the shared key (legacy tenant), unchanged: no user, a non-llmux
 * auth mode, or issuance unavailable (`ensureTenantKey` never throws).
 *
 * Also here: what that key is served from — the user's own pools, read from
 * `GET /llmux/me` with their key, never the admin key (llmux account-lending
 * trace T5, W13). The `auth` card overview (in the person's own DM only) and
 * the `key` DM render it (`src/slack/auth/builder.ts`).
 */

import { Logger } from '../logger';
import { userSettingsStore } from '../user-settings-store';
import { fetchMyPools, type LlmuxMe } from './llmux-client';
import { ensureTenantKey, storedTenantKey, type TenantKeyLease } from './llmux-tenant-keys';

const logger = new Logger('UserTenantKey');

/**
 * Naming/contact hints for a user's llmux client key, so the key is legible in
 * llmux's own admin surfaces. Both fields are optional — an unknown user still
 * gets a key (named by Slack id alone).
 */
function tenantKeyProfile(userId: string): { name?: string; email?: string } {
  const settings = userSettingsStore.getUserSettings(userId);
  return { name: settings?.slackName, email: settings?.email };
}

/** `userId`'s llmux key for this call, or null (shared key) when there is no user or no key. */
export async function userTenantKey(userId: string | undefined): Promise<TenantKeyLease | null> {
  if (!userId) return null;
  return ensureTenantKey(userId, tenantKeyProfile(userId));
}

/**
 * What the surfaces show for a person's pools.
 *   - `ok`          — the pools, from llmux.
 *   - `dm-only`     — not shown here: the card is not in the person's own DM with the bot.
 *   - `not-llmux`   — the bot is in legacy cct mode; there are no llmux pools.
 *   - `no-key`      — this person has no key yet (issued with their first task).
 *   - `unsupported` — the daemon has no `/llmux/me` (an older llmux).
 *   - `rejected`    — llmux refused the key: revoked or suspended (401), or a
 *                     key it does not know, which loopback reads as keyless (403).
 *   - `error`       — anything else (unreachable, timeout, malformed answer).
 */
export type MyPoolsView =
  | { kind: 'ok'; me: LlmuxMe }
  | { kind: 'dm-only' | 'not-llmux' | 'no-key' | 'unsupported' | 'rejected' | 'error' };

/**
 * The pools `lease` is served from, asked at the daemon that issued it. Never
 * throws. `timeoutMs` shortens the read where something waits on it (the `key` DM).
 */
export async function myPoolsForLease(lease: TenantKeyLease, opts?: { timeoutMs?: number }): Promise<MyPoolsView> {
  try {
    const result = await fetchMyPools(lease.baseUrl, lease.secret, opts);
    return result.kind === 'ok' ? result : { kind: 'unsupported' };
  } catch (err) {
    const status = (err as { status?: unknown })?.status;
    if (status === 401 || status === 403) return { kind: 'rejected' };
    // The message carries the URL and llmux's own error text, never the key.
    logger.warn('llmux pool read failed', { error: (err as Error)?.name, status });
    return { kind: 'error' };
  }
}

/**
 * The pools of `userId`'s own key — the key their work already runs on, as
 * stored ({@link storedTenantKey}): looking never issues one. Never throws.
 */
export async function loadMyPools(userId: string): Promise<MyPoolsView> {
  let lease: TenantKeyLease | null;
  try {
    lease = await storedTenantKey(userId);
  } catch (err) {
    logger.warn('llmux pool read: key lookup failed', { error: (err as Error)?.name });
    return { kind: 'error' };
  }
  if (!lease) return { kind: 'no-key' };
  return myPoolsForLease(lease);
}
