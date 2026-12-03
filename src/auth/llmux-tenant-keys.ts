import * as fs from 'node:fs';
import * as path from 'node:path';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { getAuthMode, getLlmuxAdminKey, getLlmuxSettings } from './auth-runtime';

const logger = new Logger('LlmuxTenantKeys');

/**
 * Per-Slack-user llmux client keys (`lmk-…`) — multi-tenant metering.
 *
 * In llmux mode every dispatch used to authenticate with ONE shared
 * `getLlmuxSettings().apiKey`, so llmux attributed every user's tokens to a
 * single tenant. This store issues one llmux client key per Slack user (lazily,
 * on that user's first dispatch) and hands it to `buildQueryEnv` as
 * `ANTHROPIC_API_KEY`, so llmux meters each user separately.
 *
 * Degradation contract: issuance is best effort. Every failure path returns
 * `null` and the caller falls back to the shared key (the legacy tenant) — a
 * user must never lose their dispatch because llmux would not mint a key.
 * {@link ensureTenantKey} therefore NEVER throws.
 *
 * Persistence: `DATA_DIR/llmux-tenant-keys.json`, written atomically
 * (tmp + rename) and chmod 0600 — it holds plaintext secrets, which llmux shows
 * exactly once at issuance. Nothing else logs or persists them; logs carry only
 * key ids and prefixes.
 */
interface TenantKeyRecord {
  /** llmux key id — safe to log. */
  id: string;
  /** Plaintext `lmk-…` secret. NEVER log this. */
  secret: string;
  /** Non-secret display prefix llmux returns alongside the secret. */
  keyPrefix: string;
  /** llmux key name as the issuing daemon holds it (see {@link isUsersKeyName}). */
  name: string;
  /**
   * Normalized base URL of the llmux daemon that issued this key. A key only
   * means anything to its issuer, so a record is reused ONLY while the live
   * `baseUrl` still matches; re-pointing soma-work at another llmux re-issues
   * instead of presenting a secret the new daemon never saw — which would 401
   * the dispatch WITHOUT engaging the shared-key fallback, since a stored
   * secret makes `ensureTenantKey` return non-null.
   */
  baseUrl: string;
  email?: string;
  issuedAtMs: number;
  rotatedAtMs?: number;
}

/**
 * On-disk shape. Keyed `[slackUserId][normalizedBaseUrl]` — a user legitimately
 * holds one key PER daemon (an operator can flip back and forth, and two
 * issuances for the same user can even be in flight against different daemons
 * at once). A flat per-user slot would let the slower issuance overwrite the
 * other daemon's record, turning the next lookup there into a miss that
 * force-rotates — and rotation invalidates a key that live dispatches may still
 * be using.
 *
 * v1 was the flat `[slackUserId] → record` shape; {@link load} migrates it.
 */
interface TenantKeyStore {
  version: 2;
  tenants: Record<string, Record<string, TenantKeyRecord>>;
}

/**
 * The control-plane endpoint an issuance talks to: URL **and** the admin
 * credential for exactly that URL, captured together.
 *
 * Both halves are snapshotted once per {@link ensureTenantKey} call and threaded
 * through every request. Re-reading either mid-issuance is a bug: an operator
 * flip to another daemon (with its own explicit key) would otherwise send the
 * NEW daemon's admin secret to the OLD daemon's URL.
 */
interface ControlPlaneTarget {
  baseUrl: string;
  adminKey: string;
}

/** Response of `POST /llmux/keys/new` and `POST /llmux/keys/rotate` (`.key`). */
interface LlmuxIssuedKey {
  id?: unknown;
  name?: unknown;
  key_prefix?: unknown;
  /** Plaintext secret — shown ONCE, at issuance/rotation. */
  key?: unknown;
  revoked_at_ms?: unknown;
  /** `default` or `admin` (list rows). */
  kind?: unknown;
}

const REQUEST_TIMEOUT_MS = 5_000;
/** How long a failed issuance suppresses retries for that user. */
const NEGATIVE_CACHE_MS = 10 * 60 * 1000;

let _state: TenantKeyStore | null = null;
let _storePath: string | null = null;
/** {@link tenantCacheKey} → epoch ms of the last failed issuance (retry suppressed until +TTL). */
const _negativeCache = new Map<string, number>();
/**
 * {@link tenantCacheKey} → the issuance or rotation in flight for that user and
 * daemon. Everything that reads or replaces the stored key waits for it first,
 * so concurrent dispatches issue at most one key and nobody is handed a secret
 * a rotation is about to kill. Only the settled moment matters, not the value.
 */
const _inFlight = new Map<string, Promise<unknown>>();

/**
 * Both per-user caches are scoped to the DAEMON as well as the user: a key is
 * only valid at its issuer, so an in-flight issuance against llmux A must not
 * be handed to a dispatch that now targets B, and a failure against A must not
 * suppress issuance against B.
 */
function tenantCacheKey(baseUrl: string, userId: string): string {
  return `${baseUrl}\n${userId}`;
}

function storePath(): string {
  if (_storePath === null) _storePath = path.join(DATA_DIR, 'llmux-tenant-keys.json');
  return _storePath;
}

function emptyStore(): TenantKeyStore {
  return { version: 2, tenants: {} };
}

/** A usable persisted record — anything without an id + non-empty secret is noise. */
function isTenantKeyRecord(value: unknown): value is TenantKeyRecord {
  const record = value as TenantKeyRecord | null;
  return !!record && typeof record.id === 'string' && typeof record.secret === 'string' && record.secret !== '';
}

function remembered(store: TenantKeyStore, userId: string, baseUrl: string, record: TenantKeyRecord): void {
  const byDaemon = store.tenants[userId] ?? {};
  byDaemon[baseUrl] = { ...record, baseUrl };
  store.tenants[userId] = byDaemon;
}

/** Load persisted keys, migrating v1. Never throws — a corrupt file WARNs and starts empty. */
function load(): TenantKeyStore {
  const store = emptyStore();
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf-8')) as {
      tenants?: Record<string, unknown>;
    };
    let migrated = 0;
    let dropped = 0;
    for (const [userId, entry] of Object.entries(parsed?.tenants ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      if (isTenantKeyRecord(entry)) {
        // v1: one flat record per user. Re-nest it under the daemon it names;
        // a record predating that field cannot be attributed to any daemon, and
        // presenting it to the wrong one 401s — so it is dropped and re-issued.
        const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
        if (baseUrl === '') {
          dropped += 1;
          continue;
        }
        remembered(store, userId, baseUrl, entry);
        migrated += 1;
        continue;
      }
      for (const [baseUrl, record] of Object.entries(entry as Record<string, unknown>)) {
        if (baseUrl.trim() !== '' && isTenantKeyRecord(record)) remembered(store, userId, baseUrl, record);
      }
    }
    const keys = Object.values(store.tenants).reduce((n, byDaemon) => n + Object.keys(byDaemon).length, 0);
    logger.info(`Loaded llmux tenant keys: ${keys} key(s) for ${Object.keys(store.tenants).length} user(s)`);
    if (migrated > 0) logger.info(`Migrated ${migrated} v1 tenant key record(s) to the per-daemon layout`);
    if (dropped > 0) {
      logger.warn(`Dropped ${dropped} v1 tenant key record(s) with no daemon attribution; they will be re-issued`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      logger.warn(`llmux-tenant-keys.json unreadable (${(err as Error).message}); starting empty`);
    }
  }
  return store;
}

/** Atomic persist (tmp + rename), 0600. Failure logs but never blocks a dispatch. */
function persist(store: TenantKeyStore): void {
  try {
    const target = storePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, target);
    // Best effort — a pre-existing file keeps its own mode across rename on
    // some filesystems, and a failure here must not lose the key we just got.
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      /* mode is advisory here; the key is already durable */
    }
  } catch (err) {
    logger.error(`Failed to persist llmux tenant keys: ${(err as Error).message}`);
  }
}

function state(): TenantKeyStore {
  if (_state === null) _state = load();
  return _state;
}

/**
 * llmux key name for a user. MUST embed `userId`: the Slack id is the only
 * immutable part of a user's identity here, and it is what makes an existing
 * key re-identifiable as theirs (see {@link isUsersKeyName}).
 */
function keyName(userId: string, profile?: { name?: string }): string {
  const name = profile?.name?.trim();
  return name ? `${name} (${userId})` : userId;
}

/**
 * Whether an llmux key name denotes `userId` — the display-name-independent
 * counterpart of {@link keyName}.
 *
 * Reclaim MUST NOT depend on the display name: it is mutable (Slack profile
 * edits) and may have been unknown at first issuance, so an exact-name match
 * would miss the user's existing key and mint a SECOND one, splitting their
 * billing history across two llmux tenants. Matching the immutable
 * `…(userId)` marker (or the bare id) makes reclaim deterministic.
 */
function isUsersKeyName(name: string, userId: string): boolean {
  return name === userId || name.endsWith(`(${userId})`);
}

/** Live llmux base URL, trailing slashes stripped — the form stored on records. */
function currentBaseUrl(): string {
  return getLlmuxSettings().baseUrl.replace(/\/+$/, '');
}

async function llmuxPost<T>(
  target: ControlPlaneTarget,
  pathName: string,
  body: unknown,
): Promise<{ status: number; body: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`llmux POST ${pathName} timed out`)), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${target.baseUrl}${pathName}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // From the captured target — the admin credential and the URL it was
        // resolved for always travel together.
        'x-api-key': target.adminKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: T | null = null;
    try {
      parsed = JSON.parse(text) as T;
    } catch {
      /* non-JSON body — status alone drives the decision */
    }
    return { status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

async function llmuxGetKeys(
  target: ControlPlaneTarget,
): Promise<{ status: number; body: { keys?: LlmuxIssuedKey[] } | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('llmux GET /llmux/keys timed out')), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${target.baseUrl}/llmux/keys`, {
      method: 'GET',
      headers: { 'content-type': 'application/json', 'x-api-key': target.adminKey },
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: { keys?: LlmuxIssuedKey[] } | null = null;
    try {
      parsed = JSON.parse(text) as { keys?: LlmuxIssuedKey[] };
    } catch {
      /* non-JSON body — treated as a miss */
    }
    return { status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * A usable tenant credential together with the daemon it is usable AT.
 *
 * The pair must travel together: an operator can flip `baseUrl` while an
 * issuance is in flight (or between the caller's `await` and its env build), and
 * pairing daemon A's secret with daemon B's URL yields a 401 on B instead of the
 * intended shared-key degradation. Consumers (`buildQueryEnv`) therefore take
 * BOTH fields from the lease rather than re-reading the live settings.
 */
export interface TenantKeyLease {
  /** Plaintext `lmk-…` secret. NEVER log this. */
  secret: string;
  /** Normalized baseUrl of the daemon that issued/validated this secret. */
  baseUrl: string;
}

function remember(userId: string, record: TenantKeyRecord): TenantKeyLease {
  const store = state();
  // Slot is (user, daemon): a concurrent issuance for the same user against a
  // DIFFERENT daemon must survive, whichever finishes last.
  remembered(store, userId, record.baseUrl, record);
  persist(store);
  logger.info('issued llmux tenant key', {
    userId,
    keyId: record.id,
    keyPrefix: record.keyPrefix,
    baseUrl: record.baseUrl,
    rotated: record.rotatedAtMs !== undefined,
  });
  return { secret: record.secret, baseUrl: record.baseUrl };
}

function fail(userId: string, baseUrl: string, reason: string): null {
  _negativeCache.set(tenantCacheKey(baseUrl, userId), Date.now());
  logger.warn('llmux tenant key issuance failed; falling back to the shared key', { userId, baseUrl, reason });
  return null;
}

/** Outcome of looking this user up in llmux's key list. */
type ExistingKeyLookup = { ok: true; key: { id: string; name: string } | null } | { ok: false; reason: string };

/** The user's live (non-revoked) key on the target daemon, per {@link isUsersKeyName}. */
async function findExistingKey(target: ControlPlaneTarget, userId: string): Promise<ExistingKeyLookup> {
  const listed = await llmuxGetKeys(target);
  if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
    return { ok: false, reason: `GET /llmux/keys → ${listed.status}` };
  }
  const match = listed.body.keys.find(
    (entry) =>
      entry &&
      typeof entry.name === 'string' &&
      isUsersKeyName(entry.name, userId) &&
      (entry.revoked_at_ms === null || entry.revoked_at_ms === undefined),
  );
  const id = nonEmptyString(match?.id);
  const name = typeof match?.name === 'string' ? match.name : '';
  return { ok: true, key: id ? { id, name } : null };
}

/**
 * Take ownership of a key llmux already holds for this user (our store lost the
 * secret, or this soma-work never had it). llmux shows a secret exactly once, so
 * the only way back to a usable secret is a ROTATE. The key keeps its existing
 * name — llmux has no rename, and the name is display-only.
 */
async function rotateExisting(
  userId: string,
  key: { id: string; name: string },
  email: string | undefined,
  target: ControlPlaneTarget,
): Promise<TenantKeyLease | null> {
  const rotated = await llmuxPost<{ key?: LlmuxIssuedKey }>(target, '/llmux/keys/rotate', { id: key.id });
  const secret = nonEmptyString(rotated.body?.key?.key);
  if (rotated.status !== 200 || !secret) {
    return fail(userId, target.baseUrl, `POST /llmux/keys/rotate → ${rotated.status}`);
  }
  return remember(userId, {
    id: key.id,
    secret,
    keyPrefix: nonEmptyString(rotated.body?.key?.key_prefix) ?? '',
    name: key.name,
    baseUrl: target.baseUrl,
    ...(email ? { email } : {}),
    issuedAtMs: Date.now(),
    rotatedAtMs: Date.now(),
  });
}

/**
 * Issue (or reclaim) this user's key at `target`. The target (URL + its admin
 * credential) is passed in and never re-read: every request, cache entry and the
 * returned lease must describe ONE daemon even if an operator flips the settings
 * mid-issuance.
 */
async function issue(
  userId: string,
  target: ControlPlaneTarget,
  profile?: { name?: string; email?: string },
): Promise<TenantKeyLease | null> {
  const name = keyName(userId, profile);
  const email = profile?.email?.trim() || undefined;
  const baseUrl = target.baseUrl;
  try {
    // Reclaim BEFORE creating. A user whose display name changed since their
    // first issuance would otherwise create a second key under the new name
    // (no 409, because the names differ) and split their billing history.
    // Costs one GET per issuance — i.e. per user per store lifetime.
    //
    // FAIL CLOSED when the listing itself fails: we then cannot tell "this user
    // has no key" from "we could not look", and creating on that ignorance is
    // exactly how a transient 500 mints a duplicate tenant. Degrade to the
    // shared key instead; the next dispatch after the negative-cache window
    // retries.
    const existing = await findExistingKey(target, userId);
    if (!existing.ok) return fail(userId, baseUrl, `preflight ${existing.reason}`);
    if (existing.key) return await rotateExisting(userId, existing.key, email, target);

    const created = await llmuxPost<LlmuxIssuedKey>(target, '/llmux/keys/new', {
      name,
      ...(email ? { email } : {}),
      kind: 'default',
    });
    if (created.status === 409) {
      // Race fallback: someone issued this user's key between our (successful,
      // empty) listing and our create. Re-list and reclaim.
      const raced = await findExistingKey(target, userId);
      if (!raced.ok) return fail(userId, baseUrl, raced.reason);
      if (!raced.key) return fail(userId, baseUrl, 'existing non-revoked key not found in GET /llmux/keys');
      return await rotateExisting(userId, raced.key, email, target);
    }

    const secret = nonEmptyString(created.body?.key);
    const id = nonEmptyString(created.body?.id);
    if (created.status !== 200 || !secret || !id) {
      return fail(userId, baseUrl, `POST /llmux/keys/new → ${created.status}`);
    }
    return remember(userId, {
      id,
      secret,
      keyPrefix: nonEmptyString(created.body?.key_prefix) ?? '',
      name,
      baseUrl,
      ...(email ? { email } : {}),
      issuedAtMs: Date.now(),
    });
  } catch (err) {
    // Network error / timeout / abort — never propagate; the dispatch continues
    // on the shared key.
    return fail(userId, baseUrl, (err as Error).message);
  }
}

/**
 * The llmux credential to authenticate `userId`'s dispatches with — as a
 * {@link TenantKeyLease} (secret + the daemon it belongs to) — or `null` when
 * the caller must fall back to the shared key.
 *
 * `null` (never a throw) for: non-llmux auth mode, a recent issuance failure
 * (negative-cached for 10 min so one broken llmux does not add a request per
 * dispatch), or any llmux/network error.
 *
 * The target daemon — its URL AND the admin credential resolved for that URL —
 * is snapshotted ONCE here and threaded through the store lookup, both caches,
 * every HTTP call and the returned lease, so the result is always internally
 * coherent even if the live settings change meanwhile.
 */
export async function ensureTenantKey(
  userId: string,
  profile?: { name?: string; email?: string },
): Promise<TenantKeyLease | null> {
  if (getAuthMode() !== 'llmux') return null;
  if (!userId.trim()) return null;

  const baseUrl = currentBaseUrl();
  const target: ControlPlaneTarget = { baseUrl, adminKey: getLlmuxAdminKey(baseUrl) };
  const cacheKey = tenantCacheKey(baseUrl, userId);

  // A `key rotate` in flight is about to kill the stored secret: wait for it
  // and read the store afterwards, so neither a dispatch nor the `key` DM gets
  // the dying secret. An issuance in flight lands in the store (or the
  // negative cache) the same way, so concurrent first dispatches share it.
  // The wait loop is inline on purpose: from its last empty check to the
  // `_inFlight.set` below nothing awaits, so no other caller can slip between.
  for (let pending = _inFlight.get(cacheKey); pending; pending = _inFlight.get(cacheKey)) await pending;

  // Store hit only counts for the daemon that issued the key.
  const existing = state().tenants[userId]?.[baseUrl];
  if (existing?.secret) return { secret: existing.secret, baseUrl };

  const failedAt = _negativeCache.get(cacheKey);
  if (failedAt !== undefined && Date.now() - failedAt < NEGATIVE_CACHE_MS) return null;

  const attempt = issue(userId, target, profile).finally(() => _inFlight.delete(cacheKey));
  _inFlight.set(cacheKey, attempt);
  return attempt;
}

/**
 * Replace the stored key's secret at `target` (`key rotate`). llmux rotates in
 * place: same id (usage history continues), new secret, and the old secret is
 * refused from the next request. A stored id an admin revoked is refused
 * (`revoked`); a stored id llmux has no record of falls back to {@link issue},
 * which reclaims the user's live key by name or creates one. Any other refusal
 * keeps the stored key.
 */
async function rotateStored(
  userId: string,
  target: ControlPlaneTarget,
  profile?: { name?: string; email?: string },
): Promise<RotateTenantKeyResult> {
  const issued = async (): Promise<RotateTenantKeyResult> => {
    const lease = await issue(userId, target, profile);
    return lease ? { ok: true, lease } : { ok: false, reason: 'failed' };
  };
  const failed = (reason: string): RotateTenantKeyResult => {
    fail(userId, target.baseUrl, reason);
    return { ok: false, reason: 'failed' };
  };

  const stored = state().tenants[userId]?.[target.baseUrl];
  if (!stored) return issued();
  try {
    const rotated = await llmuxPost<{ key?: LlmuxIssuedKey }>(target, '/llmux/keys/rotate', { id: stored.id });
    if (rotated.status === 404) {
      // llmux rotates only non-revoked keys, so 404 means "revoked" or "gone".
      // A revocation is an admin's decision to cut this user off — it must hold,
      // not turn into a fresh key. Only a key llmux has no record of is re-issued.
      const listed = await llmuxGetKeys(target);
      if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
        return failed(`rotate 404, then GET /llmux/keys → ${listed.status}`);
      }
      const row = listed.body.keys.find((entry) => entry?.id === stored.id);
      if (row && row.revoked_at_ms !== null && row.revoked_at_ms !== undefined) {
        logger.warn('llmux tenant key rotation refused: key revoked by an admin', { userId, keyId: stored.id });
        return { ok: false, reason: 'revoked' };
      }
      return await issued();
    }
    const secret = nonEmptyString(rotated.body?.key?.key);
    if (rotated.status !== 200 || !secret) {
      return failed(`POST /llmux/keys/rotate → ${rotated.status}`);
    }
    const email = profile?.email?.trim() || stored.email;
    const lease = remember(userId, {
      ...stored,
      secret,
      keyPrefix: nonEmptyString(rotated.body?.key?.key_prefix) ?? '',
      baseUrl: target.baseUrl,
      ...(email ? { email } : {}),
      rotatedAtMs: Date.now(),
    });
    return { ok: true, lease };
  } catch (err) {
    return failed((err as Error).message);
  }
}

/** Outcome of {@link rotateTenantKey}. `revoked`: an admin revoked the key; it stays revoked. */
export type RotateTenantKeyResult = { ok: true; lease: TenantKeyLease } | { ok: false; reason: 'revoked' | 'failed' };

/**
 * `key rotate`: revoke `userId`'s current llmux secret and issue a new one under
 * the same llmux id, then store it so the user's dispatches use it too. Never
 * throws; on `{ ok: false }` (not in llmux mode, llmux refused, or the key was
 * revoked by an admin) the stored key is left as it was.
 *
 * An explicit request is not held back by an earlier failed issuance (the
 * negative cache), and it waits for an issuance or rotation already in flight
 * so it rotates the key that one produced instead of racing it — two rotations
 * at once could leave llmux and the store holding different secrets.
 */
export async function rotateTenantKey(
  userId: string,
  profile?: { name?: string; email?: string },
): Promise<RotateTenantKeyResult> {
  if (getAuthMode() !== 'llmux' || !userId.trim()) return { ok: false, reason: 'failed' };

  const baseUrl = currentBaseUrl();
  const target: ControlPlaneTarget = { baseUrl, adminKey: getLlmuxAdminKey(baseUrl) };
  const cacheKey = tenantCacheKey(baseUrl, userId);

  // Same inline wait as ensureTenantKey: nothing awaits between the loop's
  // last empty check and the `_inFlight.set` below.
  for (let pending = _inFlight.get(cacheKey); pending; pending = _inFlight.get(cacheKey)) await pending;
  _negativeCache.delete(cacheKey);

  const attempt = rotateStored(userId, target, profile).finally(() => _inFlight.delete(cacheKey));
  _inFlight.set(cacheKey, attempt);
  return attempt;
}

/** Outcome of {@link retireHeldTenantKey}. `none`: no key held for the user at the current daemon. */
export type RetireHeldTenantKeyResult = 'rotated' | 'revoked' | 'failed' | 'none';

/**
 * Kill the secret a person may have taken out with `key`: rotate the key soma-work holds for them at the current
 * daemon and store the new secret — sent to nobody, used for their soma-work work. Unlike {@link rotateTenantKey} it
 * runs in any auth mode: llmux keeps accepting the key from other machines whatever mode soma-work is in. It waits
 * for an issuance or rotation in flight first, so a key being issued right now is the one rotated. Never throws.
 */
export async function retireHeldTenantKey(
  userId: string,
  profile?: { name?: string; email?: string },
): Promise<RetireHeldTenantKeyResult> {
  if (!userId.trim()) return 'none';
  const baseUrl = currentBaseUrl();
  const target: ControlPlaneTarget = { baseUrl, adminKey: getLlmuxAdminKey(baseUrl) };
  const cacheKey = tenantCacheKey(baseUrl, userId);
  // Same inline wait as ensureTenantKey: nothing awaits between the loop's last empty check and the `_inFlight.set`.
  for (let pending = _inFlight.get(cacheKey); pending; pending = _inFlight.get(cacheKey)) await pending;
  if (!state().tenants[userId]?.[baseUrl]) return 'none';
  _negativeCache.delete(cacheKey);
  const attempt = rotateStored(userId, target, profile).finally(() => _inFlight.delete(cacheKey));
  _inFlight.set(cacheKey, attempt);
  const result = await attempt;
  if (result.ok) return 'rotated';
  return result.reason === 'revoked' ? 'revoked' : 'failed';
}

/**
 * What llmux thinks of a stored secret:
 * - `valid`   — llmux lists the stored id, not revoked, with the secret's prefix.
 * - `stale`   — the id is gone, or its prefix moved on: someone rotated it
 *               outside soma-work (`llmux key rotate`). The stored secret now
 *               401s from any non-loopback client; only a rotation recovers it,
 *               because llmux shows a secret once.
 * - `revoked` — an admin revoked the id. `key rotate` will not undo that.
 * - `unknown` — nothing stored, or llmux could not be asked.
 */
export type TenantKeyHealth = 'valid' | 'stale' | 'revoked' | 'unknown';

/**
 * Whether llmux still accepts the stored secret of `userId` on the current
 * daemon (see {@link TenantKeyHealth}). Never throws. One `GET /llmux/keys` per
 * call — meant for the `key` command, not for every dispatch.
 */
export async function checkTenantKey(userId: string): Promise<TenantKeyHealth> {
  const baseUrl = currentBaseUrl();
  const record = state().tenants[userId]?.[baseUrl];
  if (!record) return 'unknown';
  try {
    const listed = await llmuxGetKeys({ baseUrl, adminKey: getLlmuxAdminKey(baseUrl) });
    if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) return 'unknown';
    const live = listed.body.keys.find((entry) => entry?.id === record.id);
    if (!live) return 'stale';
    if (live.revoked_at_ms !== null && live.revoked_at_ms !== undefined) return 'revoked';
    const prefix = nonEmptyString(live.key_prefix);
    if (!prefix) return 'unknown';
    return record.secret.startsWith(prefix) ? 'valid' : 'stale';
  } catch {
    return 'unknown';
  }
}

/** Non-secret metadata of a user's stored key — safe to render/log. */
export interface TenantKeyDescription {
  id: string;
  keyPrefix: string;
  name: string;
  baseUrl: string;
  issuedAtMs: number;
  rotatedAtMs?: number;
}

/**
 * Non-secret metadata of `userId`'s key for the CURRENT daemon, or `null` when
 * none is stored. Never issues — pair with {@link ensureTenantKey}, which is
 * what guarantees a record exists. Used by the `key` command DM to show key
 * identity next to the secret.
 */
export function describeTenantKey(userId: string): TenantKeyDescription | null {
  const record = state().tenants[userId]?.[currentBaseUrl()];
  if (!record) return null;
  const { id, keyPrefix, name, baseUrl, issuedAtMs, rotatedAtMs } = record;
  return { id, keyPrefix, name, baseUrl, issuedAtMs, ...(rotatedAtMs !== undefined ? { rotatedAtMs } : {}) };
}

/**
 * Who a one-time "rotate everyone" pass rotates at the current daemon (see `deploy/rotate-llmux-tenant-keys-once.ts`).
 * Every id is a Slack user id (or an environment user id) — nothing secret.
 */
export interface TenantKeyRotationPlan {
  /** Users this soma-work holds a key for at the current daemon. */
  held: string[];
  /**
   * Known users whose live key llmux holds but this store does not (the record was lost): rotating reclaims the key
   * by name — same llmux id — and stores the new secret, so the copy they may have taken dies too.
   */
  reclaim: string[];
  /**
   * Live, non-admin llmux keys this pass does not rotate: keys of no known user (another soma-work's tenants, keys
   * issued by hand — their secret is held elsewhere, and rotating would cut that holder off) and a second live key
   * under a held user's name. Listed for the operator.
   */
  untouched: Array<{ id: string; name: string }>;
}

/** The Slack id a key name carries (`Name (U…)` or a bare id) — the inverse of {@link keyName}. */
function userIdOfKeyName(name: string): string {
  const marked = /\(([^()\s]+)\)$/.exec(name);
  return marked ? marked[1] : name;
}

/**
 * Plan a rotation of every per-user key at the current daemon: one `GET /llmux/keys`. `{ ok: false }` (never a throw)
 * when not in llmux mode or llmux cannot be listed — the caller rotates nothing then.
 */
export async function planTenantKeyRotation(
  knownUserIds: ReadonlySet<string>,
): Promise<{ ok: true; plan: TenantKeyRotationPlan } | { ok: false; reason: string }> {
  if (getAuthMode() !== 'llmux') return { ok: false, reason: 'not in llmux mode' };
  const baseUrl = currentBaseUrl();
  const held = Object.keys(state().tenants)
    .filter((userId) => state().tenants[userId]?.[baseUrl])
    .sort();
  try {
    const listed = await llmuxGetKeys({ baseUrl, adminKey: getLlmuxAdminKey(baseUrl) });
    if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
      return { ok: false, reason: `GET /llmux/keys → ${listed.status}` };
    }
    const heldSet = new Set(held);
    const reclaim = new Set<string>();
    const untouched: Array<{ id: string; name: string }> = [];
    for (const entry of listed.body.keys) {
      const id = nonEmptyString(entry?.id);
      const name = typeof entry?.name === 'string' ? entry.name : '';
      if (!id || entry.kind === 'admin') continue;
      if (entry.revoked_at_ms !== null && entry.revoked_at_ms !== undefined) continue;
      const userId = userIdOfKeyName(name);
      // The held key itself is rotated by id. Another live key under a held user's name is not the one soma-work
      // holds — it is listed, not guessed at.
      if (heldSet.has(userId) && state().tenants[userId]?.[baseUrl]?.id === id) continue;
      // One reclaim per user (it rotates the first live key under the name, as issuance does); a second is listed.
      if (!heldSet.has(userId) && !reclaim.has(userId) && knownUserIds.has(userId) && isUsersKeyName(name, userId)) {
        reclaim.add(userId);
        continue;
      }
      untouched.push({ id, name });
    }
    return { ok: true, plan: { held, reclaim: [...reclaim].sort(), untouched } };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/** Test-only: reset module state (and optionally point the store elsewhere). */
export function resetLlmuxTenantKeysForTests(overridePath?: string): void {
  _state = null;
  _storePath = overridePath ?? null;
  _negativeCache.clear();
  _inFlight.clear();
}
