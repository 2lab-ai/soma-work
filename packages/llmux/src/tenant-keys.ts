import * as path from 'node:path';
import type { LlmuxLogger } from './logger';
import type { LlmuxConnection } from './settings';
import { isJsonObject, loadStored, saveStored } from './stored-json';

/**
 * Per-person llmux client keys (`lmk-…`) — multi-tenant metering.
 *
 * On one shared client key llmux attributes everybody's tokens to a single
 * tenant. This store issues one key per person (lazily, on their first
 * dispatch); the bot runs their work with it as `ANTHROPIC_API_KEY`, so llmux
 * meters each of them separately. A user id is any id that never changes for a
 * person — this bot uses the Slack one.
 *
 * Degradation contract: issuance is best effort. Every failure path returns
 * `null` and the caller falls back to the shared key (the legacy tenant) — a
 * user must never lose their dispatch because llmux would not mint a key.
 * {@link ensureTenantKey} therefore NEVER throws.
 *
 * Persistence: the file the bot names and its `.bak`, 0600 — they hold plaintext
 * secrets, which llmux shows exactly once at issuance. Nothing else logs or
 * persists them; logs carry only key ids and prefixes. While that file cannot be
 * read and has no usable `.bak`, no key is issued or rotated and the file is not
 * written: starting empty would replace everyone's key.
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
   * `baseUrl` still matches; re-pointing the bot at another llmux re-issues
   * instead of presenting a secret the new daemon never saw — which would 401
   * the dispatch WITHOUT engaging the shared-key fallback, since a stored
   * secret makes `ensureTenantKey` return non-null.
   */
  baseUrl: string;
  email?: string;
  issuedAtMs: number;
  rotatedAtMs?: number;
  /**
   * Set before a rotation is asked for, gone with its answer. While it is there llmux may refuse this secret: the next
   * use rotates again. In the file before the request leaves, so a bot that dies in between knows it too.
   */
  unanswered?: true;
}

/** Whether a request that failed with `err` cannot have reached llmux. */
const neverArrived = (err: unknown): boolean =>
  ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(
    String((err as { cause?: { code?: unknown } })?.cause?.code),
  );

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
  /**
   * List rows: requests that presented this key's pre-rotation secret since llmux started (`{ requests, last_ms }`;
   * llmux accepts such a secret from loopback only).
   */
  retired_secret?: unknown;
}

const REQUEST_TIMEOUT_MS = 5_000;
/** How long a failed issuance suppresses retries for that user. */
const NEGATIVE_CACHE_MS = 10 * 60 * 1000;
/** The same for a key whose rotation was not answered: its owner is on the shared key only until llmux is back. */
const UNANSWERED_RETRY_MS = 30_000;

/** How long a key whose admin rotation went unanswered is kept from adoption — far past any POST still in flight. */
const UNCONFIRMED_QUARANTINE_MS = 60_000;
/** How long a key file that could not be read is left before it is tried again. */
const UNREAD_RETRY_MS = 10_000;
/**
 * Both per-user caches are scoped to the DAEMON as well as the user: a key is
 * only valid at its issuer, so an in-flight issuance against llmux A must not
 * be handed to a dispatch that now targets B, and a failure against A must not
 * suppress issuance against B.
 */
function tenantCacheKey(baseUrl: string, userId: string): string {
  return `${baseUrl}\n${userId}`;
}

function emptyStore(): TenantKeyStore {
  return { version: 2, tenants: {} };
}

/** A usable persisted record — anything without an id + non-empty secret is noise. */
function isTenantKeyRecord(value: unknown): value is TenantKeyRecord {
  const record = value as TenantKeyRecord | null;
  return !!record && typeof record.id === 'string' && typeof record.secret === 'string' && record.secret !== '';
}

/** A daemon's address as the store is keyed by it. */
function normalizedBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function remembered(store: TenantKeyStore, userId: string, baseUrl: string, record: TenantKeyRecord): void {
  const byDaemon = store.tenants[userId] ?? {};
  byDaemon[baseUrl] = { ...record, baseUrl };
  store.tenants[userId] = byDaemon;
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

async function llmuxGet<T>(target: ControlPlaneTarget, route: string): Promise<{ status: number; body: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`llmux GET ${route} timed out`)), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${target.baseUrl}${route}`, {
      method: 'GET',
      headers: { 'content-type': 'application/json', 'x-api-key': target.adminKey },
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: T | null = null;
    try {
      parsed = JSON.parse(text) as T;
    } catch {
      /* non-JSON body — treated as a miss */
    }
    return { status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

function llmuxGetKeys(
  target: ControlPlaneTarget,
): Promise<{ status: number; body: { keys?: LlmuxIssuedKey[] } | null }> {
  return llmuxGet<{ keys?: LlmuxIssuedKey[] }>(target, '/llmux/keys');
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
 * intended shared-key degradation. Consumers therefore take
 * BOTH fields from the lease rather than re-reading the live settings.
 */
export interface TenantKeyLease {
  /** Plaintext `lmk-…` secret. NEVER log this. */
  secret: string;
  /** Normalized baseUrl of the daemon that issued/validated this secret. */
  baseUrl: string;
  /**
   * The secret works but could not be saved. Every use tries again; until one
   * succeeds, a restart of the bot loses it.
   */
  unsaved?: true;
}

/** Outcome of looking this user up in llmux's key list. */
type ExistingKeyLookup =
  | { ok: true; key: { id: string; name: string } | null; revoked: boolean }
  | { ok: false; reason: string };

/**
 * The user's live (non-revoked) key on the target daemon, per {@link isUsersKeyName}. `revoked`: they have none, and an
 * admin took one away.
 */
async function findExistingKey(target: ControlPlaneTarget, userId: string): Promise<ExistingKeyLookup> {
  const listed = await llmuxGetKeys(target);
  if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
    return { ok: false, reason: `GET /llmux/keys → ${listed.status}` };
  }
  const theirs = listed.body.keys.filter(
    (entry) =>
      entry &&
      typeof entry.name === 'string' &&
      isUsersKeyName(entry.name, userId) &&
      // Its secret would go to the person's agents.
      entry.kind !== 'admin',
  );
  const match = theirs.find((entry) => entry.revoked_at_ms === null || entry.revoked_at_ms === undefined);
  const id = nonEmptyString(match?.id);
  // Taken for “no key”, it would get a second one beside it.
  if (match && !id) return { ok: false, reason: 'GET /llmux/keys → a key without an id' };
  const name = typeof match?.name === 'string' ? match.name : '';
  return { ok: true, key: id ? { id, name } : null, revoked: !match && theirs.length > 0 };
}

/**
 * Outcome of {@link rotateTenantKey}. `revoked`: an admin revoked the key; it stays revoked. `failed`: the stored key
 * is as it was. A rotation llmux made and the bot could not save is `ok` with `lease.unsaved`: the old secret is dead.
 */
export type RotateTenantKeyResult = { ok: true; lease: TenantKeyLease } | { ok: false; reason: 'revoked' | 'failed' };

/**
 * Outcome of {@link retireHeldTenantKey}. `none`: no key held for the user at the current daemon. `unsaved`: rotated —
 * the old secret is dead — but the new one is not in the file ({@link TenantKeyLease.unsaved}).
 */
export type RetireHeldTenantKeyResult = 'rotated' | 'unsaved' | 'revoked' | 'failed' | 'none';

/**
 * What llmux thinks of a stored secret:
 * - `valid`   — llmux lists the stored id, not revoked, with the secret's prefix.
 * - `stale`   — the id is gone, or its prefix moved on: someone rotated it
 *               outside the bot (`llmux key rotate`). The stored secret now
 *               401s from any non-loopback client; only a rotation recovers it,
 *               because llmux shows a secret once.
 * - `revoked` — an admin revoked the id, or with nothing stored every key of theirs. `key rotate` will not undo that.
 * - `unknown` — nothing stored, or llmux could not be asked.
 */
export type TenantKeyHealth = 'valid' | 'stale' | 'revoked' | 'unknown';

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
 * Who a one-time "rotate everyone" pass rotates at the current daemon.
 * User ids only — nothing secret.
 */
export interface TenantKeyRotationPlan {
  /** Users this bot holds a key for at the current daemon — the keys the pass rotates (by stored id). */
  held: string[];
  /**
   * Live, non-admin llmux keys the pass does not rotate, listed for the operator: every key this bot does not
   * hold — another bot's tenants (a dev and a prod bot in one workspace name their keys alike, so a name is no
   * proof of ownership), keys issued by hand, a second key under a held user's name.
   */
  untouched: Array<{ id: string; name: string }>;
}

/** The llmux usage window {@link describeHeldTenantKeyUsage} counts requests over (`GET /llmux/keys/usage?window=`). */
const HELD_TENANT_KEY_USAGE_WINDOW = '24h';

/**
 * How the keys this bot holds at the current daemon were used — counts only (no user, key id, name or email),
 * so it may go into a public deploy log. The one-time rotation pass records it just before it rotates: requests on the
 * held keys show each person's work was being metered on their own key, and {@link retiredSecretRequests} shows
 * whether anything still presented a secret an earlier rotation replaced.
 */
export interface HeldTenantKeyUsage {
  /** llmux usage window of {@link keysWithRequests} and {@link requests}. */
  window: string;
  /** People this bot holds a key for at the current daemon. */
  heldKeys: number;
  /** Held keys with at least one request in the window. */
  keysWithRequests: number;
  /** Requests on held keys in the window. */
  requests: number;
  /**
   * Requests that presented a held key's pre-rotation secret since llmux started (`retired_secret` on
   * `GET /llmux/keys`; llmux accepts such a secret from loopback only, so 0 means nothing used a replaced secret).
   */
  retiredSecretRequests: number;
}

/** A count llmux sent: a non-negative safe integer, or `null` when it is anything else (unknown, never zero). */
const countOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

type UnheldRotations = Record<string, Record<string, number>>;

/** The rotations of an unheld-key record. Throws when it is not one: every daemon bucket is an object of numbers. */
function asUnheldRotations(value: unknown): UnheldRotations {
  const rotations = isJsonObject(value) ? value.rotations : undefined;
  if (!isJsonObject(rotations)) throw new Error('no rotations object');
  for (const bucket of Object.values(rotations)) {
    if (!isJsonObject(bucket)) throw new Error('malformed rotations bucket');
    if (Object.values(bucket).some((at) => typeof at !== 'number')) throw new Error('malformed rotation time');
  }
  return rotations as UnheldRotations;
}

/** The `tenants` of a key file, any version. Throws when it is not one. */
function asStoredTenants(value: unknown): Record<string, unknown> {
  const tenants = isJsonObject(value) ? value.tenants : undefined;
  if (!isJsonObject(tenants)) throw new Error('no tenants object');
  return tenants;
}

/** A live, non-admin row of `GET /llmux/keys` this bot does not hold — `{ id, name }`, or `null`. */
function unheldRow(entry: LlmuxIssuedKey | null | undefined, held: Set<string>): { id: string; name: string } | null {
  const id = nonEmptyString(entry?.id);
  if (!id || !entry || entry.kind === 'admin' || held.has(id)) return null;
  if (entry.revoked_at_ms !== null && entry.revoked_at_ms !== undefined) return null;
  return { id, name: typeof entry.name === 'string' ? entry.name : '' };
}

/** A live, non-admin llmux key this bot does not hold. `rotatedAtMs`: when an admin last rotated it here. */
export interface UnheldTenantKey {
  id: string;
  name: string;
  rotatedAtMs?: number;
}

/**
 * Outcome of {@link rotateUnheldTenantKey}:
 * - `rotated`   — llmux answered 200 to the rotation: the old secret no longer works.
 * - `refused`   — not a live, non-admin key this bot does not hold (it holds it, it is an admin key, it is revoked,
 *                 or llmux does not list it — also when it disappeared before the POST): nothing was rotated.
 * - `failed`    — llmux could not be listed, or answered the rotation with an error: nothing was rotated.
 * - `unconfirmed` — the rotation was sent but no answer came back (connection lost, timeout): llmux may have rotated
 *                 the key. Rotating again is safe — the new secret goes to nobody either way.
 */
export type RotateUnheldTenantKeyResult = 'rotated' | 'refused' | 'failed' | 'unconfirmed';

export interface TenantKeysOptions {
  connection: LlmuxConnection;
  /** The key store. `llmux-unheld-key-rotations.json` sits beside it. */
  file: () => string;
  logger: LlmuxLogger;
}

/** The per-person keys of the llmux at `connection`, kept in `file`. */
export function createTenantKeys({ connection, file, logger }: TenantKeysOptions) {
  let _state: TenantKeyStore | null = null;
  /** While the file cannot be read: why, and when (epoch ms) to try it again. */
  let _unread: { error: Error; retryAtMs: number } | null = null;
  /** {@link tenantCacheKey} of the keys whose secret is in memory only: the save after their issuance failed. */
  const _unsaved = new Set<string>();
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
   * An admin rotation of a key this bot does not hold ({@link rotateUnheldTenantKey}), while it runs. Every
   * issuance and rotation waits for it: an issuance may adopt a key by name (`rotateExisting`), and an adoption landing
   * between that rotation's check and its POST would store a secret the admin rotation then kills.
   */
  let _unheldRotation: Promise<void> | null = null;

  /**
   * `baseUrl\nkeyId` → until when (epoch ms) no issuance adopts that key: its admin rotation was sent but unanswered
   * (`unconfirmed`), so llmux may still apply it — after an adoption had stored a new secret, killing that one.
   */
  const _unconfirmedUnheld = new Map<string, number>();

  function quarantined(baseUrl: string, keyId: string): boolean {
    const key = `${baseUrl}\n${keyId}`;
    const until = _unconfirmedUnheld.get(key);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    _unconfirmedUnheld.delete(key);
    return false;
  }

  /** What a user's issuance or rotation at `cacheKey` must wait for before it starts (`undefined`: nothing). */
  function pendingFor(cacheKey: string): Promise<unknown> | undefined {
    return _inFlight.get(cacheKey) ?? _unheldRotation ?? undefined;
  }

  /** Load persisted keys, migrating v1. Throws when the file is there and neither it nor its `.bak` is usable. */
  function load(): TenantKeyStore {
    const store = emptyStore();
    const tenants = loadStored(file(), asStoredTenants);
    if (tenants === null) return store;
    let migrated = 0;
    let dropped = 0;
    for (const [userId, entry] of Object.entries(tenants)) {
      if (!entry || typeof entry !== 'object') continue;
      if (isTenantKeyRecord(entry)) {
        // v1: one flat record per user. Re-nest it under the daemon it names;
        // a record predating that field cannot be attributed to any daemon, and
        // presenting it to the wrong one 401s — so it is dropped and re-issued.
        const baseUrl = typeof entry.baseUrl === 'string' ? normalizedBaseUrl(entry.baseUrl) : '';
        if (baseUrl === '') {
          dropped += 1;
          continue;
        }
        remembered(store, userId, baseUrl, entry);
        migrated += 1;
        continue;
      }
      for (const [baseUrl, record] of Object.entries(entry as Record<string, unknown>)) {
        const at = normalizedBaseUrl(baseUrl);
        if (at !== '' && isTenantKeyRecord(record)) remembered(store, userId, at, record);
      }
    }
    const keys = Object.values(store.tenants).reduce((n, byDaemon) => n + Object.keys(byDaemon).length, 0);
    logger.info(`Loaded llmux tenant keys: ${keys} key(s) for ${Object.keys(store.tenants).length} user(s)`);
    if (migrated > 0) logger.info(`Migrated ${migrated} v1 tenant key record(s) to the per-daemon layout`);
    if (dropped > 0) {
      logger.warn(`Dropped ${dropped} v1 tenant key record(s) with no daemon attribution; they will be re-issued`);
    }
    return store;
  }

  /** Save every key held. False, and logged, when it failed: what changed is then in memory only. */
  function persist(): boolean {
    try {
      saveStored(file(), state(), logger);
      _unsaved.clear();
      return true;
    } catch (err) {
      logger.error(`Failed to save the llmux tenant keys: ${(err as Error).message}`);
      return false;
    }
  }

  /** The keys held. Throws while the file cannot be read ({@link load}); it is tried again every few seconds. */
  function state(): TenantKeyStore {
    if (_state !== null) return _state;
    if (_unread !== null && Date.now() < _unread.retryAtMs) throw _unread.error;
    try {
      _state = load();
      _unread = null;
      return _state;
    } catch (err) {
      const error = new Error(`${path.basename(file())} cannot be read: ${(err as Error).message}`);
      _unread = { error, retryAtMs: Date.now() + UNREAD_RETRY_MS };
      logger.error(`${error.message}. No llmux tenant key is issued or rotated until it is repaired`);
      throw error;
    }
  }

  /** Live llmux base URL, trailing slashes stripped — the form stored on records. */
  function currentBaseUrl(): string {
    return normalizedBaseUrl(connection.settings().baseUrl);
  }

  function leaseOf(userId: string, { secret, baseUrl }: TenantKeyRecord): TenantKeyLease {
    return { secret, baseUrl, ...(_unsaved.has(tenantCacheKey(baseUrl, userId)) ? { unsaved: true } : {}) };
  }

  function remember(userId: string, record: TenantKeyRecord): TenantKeyLease {
    // Slot is (user, daemon): a concurrent issuance for the same user against a
    // DIFFERENT daemon must survive, whichever finishes last.
    remembered(state(), userId, record.baseUrl, record);
    if (!persist()) _unsaved.add(tenantCacheKey(record.baseUrl, userId));
    logger.info('issued llmux tenant key', {
      userId,
      keyId: record.id,
      keyPrefix: record.keyPrefix,
      baseUrl: record.baseUrl,
      rotated: record.rotatedAtMs !== undefined,
    });
    return leaseOf(userId, record);
  }

  function fail(userId: string, baseUrl: string, reason: string): null {
    _negativeCache.set(tenantCacheKey(baseUrl, userId), Date.now());
    logger.warn('llmux tenant key issuance failed; falling back to the shared key', { userId, baseUrl, reason });
    return null;
  }

  /**
   * Take ownership of a key llmux already holds for this user (our store lost the
   * secret, or this bot never had it). llmux shows a secret exactly once, so
   * the only way back to a usable secret is a ROTATE. The key keeps its existing
   * name — llmux has no rename, and the name is display-only.
   */
  async function rotateExisting(
    userId: string,
    key: { id: string; name: string },
    email: string | undefined,
    target: ControlPlaneTarget,
  ): Promise<TenantKeyLease | null> {
    if (quarantined(target.baseUrl, key.id)) {
      // An admin rotation of this key went unanswered a moment ago and may still land: adopt it later.
      return fail(userId, target.baseUrl, 'its llmux key is under an unconfirmed admin rotation');
    }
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
      // Under a new display name llmux would give out a second key, and the revocation would mean nothing.
      if (existing.revoked) return fail(userId, baseUrl, 'an admin revoked their key');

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
   * `null` (never a throw) for: no user, a key file that cannot be read, a recent
   * issuance failure (negative-cached — {@link NEGATIVE_CACHE_MS} — so one broken llmux
   * does not add a request per dispatch), or any llmux/network error.
   *
   * The target daemon — its URL AND the admin credential resolved for that URL —
   * is one pair, threaded through both caches, every HTTP call and the returned
   * lease, so the result is always internally coherent even if the live settings
   * change meanwhile.
   */
  async function ensureTenantKey(
    userId: string,
    profile?: { name?: string; email?: string },
  ): Promise<TenantKeyLease | null> {
    if (!userId.trim()) return null;

    const baseUrl = currentBaseUrl();
    const cacheKey = tenantCacheKey(baseUrl, userId);

    // A `key rotate` in flight is about to kill the stored secret: wait for it
    // and read the store afterwards, so neither a dispatch nor the `key` DM gets
    // the dying secret. An issuance in flight lands in the store (or the
    // negative cache) the same way, so concurrent first dispatches share it.
    // The wait loop is inline on purpose: from its last empty check to the
    // `_inFlight.set` below nothing awaits, so no other caller can slip between.
    for (let pending = pendingFor(cacheKey); pending; pending = pendingFor(cacheKey)) await pending;

    // Store hit only counts for the daemon that issued the key.
    let existing: TenantKeyRecord | undefined;
    try {
      existing = state().tenants[userId]?.[baseUrl];
    } catch {
      return null; // state() logged why
    }
    if (existing?.secret && !existing.unanswered) {
      if (_unsaved.size > 0) persist();
      return leaseOf(userId, existing);
    }

    const failedAt = _negativeCache.get(cacheKey);
    const wait = existing?.unanswered ? UNANSWERED_RETRY_MS : NEGATIVE_CACHE_MS;
    if (failedAt !== undefined && Date.now() - failedAt < wait) return null;

    // An address changed while this waited: the admin key read now belongs to the new one.
    if (currentBaseUrl() !== baseUrl) return ensureTenantKey(userId, profile);
    // Only here, where llmux is asked: a stored key is every turn's way, and this may read llmux's own config.
    const target: ControlPlaneTarget = { baseUrl, adminKey: connection.adminKey(baseUrl) };

    const held = existing;
    const attempt = (held ? rotatedAgain(userId, held, target, profile) : issue(userId, target, profile)).finally(() =>
      _inFlight.delete(cacheKey),
    );
    _inFlight.set(cacheKey, attempt);
    return attempt;
  }

  /**
   * `userId`'s key for the current daemon as it is stored now, or `null` — never
   * issues and never calls llmux. For surfaces that only look at a person's key
   * (the `auth` card's pool view, W13): viewing must not mint one. A `key rotate`
   * or issuance in flight is waited for, as in {@link ensureTenantKey}, so the
   * dying secret is not handed out. Throws while the key file cannot be read:
   * that is not "no key".
   */
  async function storedTenantKey(userId: string): Promise<TenantKeyLease | null> {
    if (!userId.trim()) return null;
    const baseUrl = currentBaseUrl();
    const cacheKey = tenantCacheKey(baseUrl, userId);
    for (let pending = pendingFor(cacheKey); pending; pending = pendingFor(cacheKey)) await pending;
    const existing = state().tenants[userId]?.[baseUrl];
    return existing?.secret && !existing.unanswered ? leaseOf(userId, existing) : null;
  }

  /**
   * Replace the stored key's secret at `target` (`key rotate`). llmux rotates in
   * place: same id (usage history continues), new secret, and the old secret is
   * refused from the next request. A stored id an admin revoked is refused
   * (`revoked`); a stored id llmux has no record of falls back to {@link issue},
   * which reclaims the user's live key by name or creates one. Any other refusal
   * keeps the stored key. So does a key file that cannot be written: llmux is
   * not asked then, because it would refuse the old secret from there on.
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

    try {
      const stored = state().tenants[userId]?.[target.baseUrl];
      if (!stored) return await issued();
      const { unanswered: _, ...known } = stored;
      /** llmux did nothing: the stored secret is what it was before. */
      const undone = () => {
        remembered(state(), userId, target.baseUrl, stored);
        persist();
      };
      remembered(state(), userId, target.baseUrl, { ...known, unanswered: true });
      if (!persist()) {
        remembered(state(), userId, target.baseUrl, stored);
        return failed('the key file cannot be written');
      }
      const rotated = await llmuxPost<{ key?: LlmuxIssuedKey }>(target, '/llmux/keys/rotate', { id: stored.id }).catch(
        (err: unknown) => {
          if (neverArrived(err)) undone();
          throw err;
        },
      );
      if (rotated.status !== 200) undone();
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
        ...known,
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

  /**
   * The key of a rotation that was never answered, rotated once more. One an admin revoked meanwhile stays what it is —
   * refused — instead of turning into the shared key.
   */
  async function rotatedAgain(
    userId: string,
    held: TenantKeyRecord,
    target: ControlPlaneTarget,
    profile?: { name?: string; email?: string },
  ): Promise<TenantKeyLease | null> {
    const result = await rotateStored(userId, target, profile);
    if (result.ok) return result.lease;
    return result.reason === 'revoked' ? leaseOf(userId, held) : null;
  }

  /**
   * `key rotate`: revoke `userId`'s current llmux secret and issue a new one under
   * the same llmux id, then store it so the user's dispatches use it too. Never
   * throws; on `{ ok: false }` (no user, llmux refused, or the key was
   * revoked by an admin) the stored key is left as it was.
   *
   * An explicit request is not held back by an earlier failed issuance (the
   * negative cache), and it waits for an issuance or rotation already in flight
   * so it rotates the key that one produced instead of racing it — two rotations
   * at once could leave llmux and the store holding different secrets.
   */
  async function rotateTenantKey(
    userId: string,
    profile?: { name?: string; email?: string },
  ): Promise<RotateTenantKeyResult> {
    if (!userId.trim()) return { ok: false, reason: 'failed' };

    const baseUrl = currentBaseUrl();
    const target: ControlPlaneTarget = { baseUrl, adminKey: connection.adminKey(baseUrl) };
    const cacheKey = tenantCacheKey(baseUrl, userId);

    // Same inline wait as ensureTenantKey: nothing awaits between the loop's
    // last empty check and the `_inFlight.set` below.
    for (let pending = pendingFor(cacheKey); pending; pending = pendingFor(cacheKey)) await pending;
    _negativeCache.delete(cacheKey);

    const attempt = rotateStored(userId, target, profile).finally(() => _inFlight.delete(cacheKey));
    _inFlight.set(cacheKey, attempt);
    return attempt;
  }

  /**
   * Kill the secret a person may have taken out with `key`: rotate the key the bot holds for them at the current
   * daemon and store the new secret — sent to nobody, used for their work with this bot. It waits for an issuance or
   * rotation in flight first, so a key being issued right now is the one rotated. Never throws.
   */
  async function retireHeldTenantKey(
    userId: string,
    profile?: { name?: string; email?: string },
  ): Promise<RetireHeldTenantKeyResult> {
    if (!userId.trim()) return 'none';
    const baseUrl = currentBaseUrl();
    const target: ControlPlaneTarget = { baseUrl, adminKey: connection.adminKey(baseUrl) };
    const cacheKey = tenantCacheKey(baseUrl, userId);
    // Same inline wait as ensureTenantKey: nothing awaits between the loop's last empty check and the `_inFlight.set`.
    for (let pending = pendingFor(cacheKey); pending; pending = pendingFor(cacheKey)) await pending;
    try {
      if (!state().tenants[userId]?.[baseUrl]) return 'none';
    } catch {
      return 'failed'; // state() logged why
    }
    _negativeCache.delete(cacheKey);
    const attempt = rotateStored(userId, target, profile).finally(() => _inFlight.delete(cacheKey));
    _inFlight.set(cacheKey, attempt);
    const result = await attempt;
    if (result.ok) return result.lease.unsaved ? 'unsaved' : 'rotated';
    return result.reason === 'revoked' ? 'revoked' : 'failed';
  }

  /**
   * Whether llmux still accepts the stored secret of `userId` on the current
   * daemon (see {@link TenantKeyHealth}). Never throws. One `GET /llmux/keys` per
   * call — meant for the `key` command, not for every dispatch.
   */
  async function checkTenantKey(userId: string): Promise<TenantKeyHealth> {
    const baseUrl = currentBaseUrl();
    try {
      const record = state().tenants[userId]?.[baseUrl];
      const target = { baseUrl, adminKey: connection.adminKey(baseUrl) };
      if (!record) {
        const theirs = await findExistingKey(target, userId);
        return theirs.ok && theirs.revoked ? 'revoked' : 'unknown';
      }
      const listed = await llmuxGetKeys(target);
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

  /**
   * Non-secret metadata of `userId`'s key for the CURRENT daemon, or `null` when
   * none is stored. Never issues — pair with {@link ensureTenantKey}, which is
   * what guarantees a record exists. Used by the `key` command DM to show key
   * identity next to the secret. Throws while the key file cannot be read.
   */
  function describeTenantKey(userId: string): TenantKeyDescription | null {
    const record = state().tenants[userId]?.[currentBaseUrl()];
    if (!record) return null;
    const { id, keyPrefix, name, baseUrl, issuedAtMs, rotatedAtMs } = record;
    return { id, keyPrefix, name, baseUrl, issuedAtMs, ...(rotatedAtMs !== undefined ? { rotatedAtMs } : {}) };
  }

  /**
   * Plan a rotation of every key this bot holds at the current daemon: one `GET /llmux/keys`. `{ ok: false }`
   * (never a throw) when llmux cannot be listed or the key file cannot be read — the caller rotates nothing then.
   */
  async function planTenantKeyRotation(): Promise<
    { ok: true; plan: TenantKeyRotationPlan } | { ok: false; reason: string }
  > {
    const baseUrl = currentBaseUrl();
    try {
      const tenants = state().tenants;
      const held = Object.keys(tenants)
        .filter((userId) => tenants[userId]?.[baseUrl])
        .sort();
      const heldIds = new Set(held.map((userId) => tenants[userId]?.[baseUrl]?.id));
      const listed = await llmuxGetKeys({ baseUrl, adminKey: connection.adminKey(baseUrl) });
      if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
        return { ok: false, reason: `GET /llmux/keys → ${listed.status}` };
      }
      const untouched: Array<{ id: string; name: string }> = [];
      for (const entry of listed.body.keys) {
        const id = nonEmptyString(entry?.id);
        if (!id || entry.kind === 'admin' || heldIds.has(id)) continue;
        if (entry.revoked_at_ms !== null && entry.revoked_at_ms !== undefined) continue;
        untouched.push({ id, name: typeof entry.name === 'string' ? entry.name : '' });
      }
      return { ok: true, plan: { held, untouched } };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /**
   * {@link HeldTenantKeyUsage} at the current daemon: `GET /llmux/keys/usage?window=24h` and `GET /llmux/keys`, both
   * admin. `null` (never a throw) when llmux has no usage view (an older llmux) or does not answer, or
   * a held key's count comes in another shape (unknown, never recorded as zero).
   */
  async function describeHeldTenantKeyUsage(): Promise<HeldTenantKeyUsage | null> {
    const baseUrl = currentBaseUrl();
    try {
      const tenants = state().tenants;
      const held = Object.keys(tenants).filter((userId) => tenants[userId]?.[baseUrl]);
      const heldIds = new Set(held.map((userId) => tenants[userId]?.[baseUrl]?.id));
      const target: ControlPlaneTarget = { baseUrl, adminKey: connection.adminKey(baseUrl) };
      const [usage, listed] = await Promise.all([
        llmuxGet<{ tenants?: Array<{ tenant?: unknown; requests?: unknown }> }>(
          target,
          `/llmux/keys/usage?window=${HELD_TENANT_KEY_USAGE_WINDOW}`,
        ),
        llmuxGetKeys(target),
      ]);
      const rows = usage.status === 200 ? usage.body?.tenants : undefined;
      const keys = listed.status === 200 ? listed.body?.keys : undefined;
      if (!Array.isArray(rows) || !Array.isArray(keys)) {
        logger.warn('llmux key usage unavailable', { usage: usage.status, keys: listed.status });
        return null;
      }
      // A held key's count in any other shape makes the whole snapshot unknown: a zero in its place would claim nobody
      // used their key, or nobody used a replaced secret, when the count could not be read.
      const malformed = (what: string): null => {
        logger.warn('llmux key usage unavailable: a count of a held key has the wrong shape', { what });
        return null;
      };
      // A row that names no key may be a held key's: skipping it could hide that key's requests, so it too is unknown.
      const used = new Set<string>();
      let requests = 0;
      for (const row of rows) {
        if (typeof row?.tenant !== 'string' || row.tenant === '') return malformed('tenant');
        if (!heldIds.has(row.tenant)) continue;
        const n = countOf(row.requests);
        if (n === null) return malformed('requests');
        if (n > 0) used.add(row.tenant);
        requests += n;
      }
      let retiredSecretRequests = 0;
      for (const entry of keys) {
        const id = nonEmptyString(entry?.id);
        if (!id) return malformed('key id');
        if (!heldIds.has(id)) continue;
        // llmux leaves `retired_secret` out for a key no replaced secret came back for.
        if (entry.retired_secret === undefined || entry.retired_secret === null) continue;
        const n = countOf((entry.retired_secret as { requests?: unknown }).requests);
        if (n === null) return malformed('retired_secret');
        retiredSecretRequests += n;
      }
      return {
        window: HELD_TENANT_KEY_USAGE_WINDOW,
        heldKeys: held.length,
        keysWithRequests: used.size,
        requests,
        retiredSecretRequests,
      };
    } catch (err) {
      logger.warn('llmux key usage unavailable', { error: (err as Error).message });
      return null;
    }
  }

  /**
   * When an admin rotated a key this bot does not hold ({@link rotateUnheldTenantKey}), per daemon:
   * `llmux-unheld-key-rotations.json` (beside the tenant key store), `{ [baseUrl]: { [keyId]: epoch ms } }`.
   * Ids and times only — the new secret is never kept. Shown on the Claude Code 키 tab so an admin sees which keys were
   * already rotated.
   */
  function unheldRotationsPath(): string {
    return path.join(path.dirname(file()), 'llmux-unheld-key-rotations.json');
  }

  /**
   * The record — from its `.bak` when the file itself is missing or unreadable — or `null` when something is there but
   * nothing readable: a caller must then not write over it (that would drop every earlier rotation). Empty only when
   * neither file exists.
   */
  function readUnheldRotations(): UnheldRotations | null {
    try {
      return loadStored(unheldRotationsPath(), asUnheldRotations) ?? {};
    } catch (err) {
      logger.error(`llmux-unheld-key-rotations.json cannot be read: ${(err as Error).message}`);
      return null;
    }
  }

  function recordUnheldRotation(baseUrl: string, keyId: string, atMs: number): void {
    try {
      const rotations = readUnheldRotations();
      // Unreadable: leave the file for an operator rather than replace its history with this one entry.
      if (rotations === null) return;
      rotations[baseUrl] = { ...(rotations[baseUrl] ?? {}), [keyId]: atMs };
      saveStored(unheldRotationsPath(), { version: 1, rotations }, logger);
    } catch (err) {
      // The rotation itself happened; only the tab's "rotated at" is lost.
      logger.error(`Failed to record an llmux unheld key rotation: ${(err as Error).message}`, { keyId });
    }
  }

  /** Ids of the keys this bot holds at `baseUrl`. */
  function heldKeyIds(baseUrl: string): Set<string> {
    const ids = new Set<string>();
    for (const byDaemon of Object.values(state().tenants)) {
      const id = byDaemon?.[baseUrl]?.id;
      if (id) ids.add(id);
    }
    return ids;
  }

  /**
   * The live, non-admin llmux keys at the current daemon this bot does not hold (hand-issued keys, another
   * bot's tenants, a service's key) — what the one-time rotation pass leaves for an admin to decide on, key by
   * key. Ids, names and when an admin last rotated it here. One `GET /llmux/keys`. Never throws.
   */
  async function listUnheldTenantKeys(): Promise<
    { ok: true; keys: UnheldTenantKey[] } | { ok: false; reason: string }
  > {
    const baseUrl = currentBaseUrl();
    try {
      const listed = await llmuxGetKeys({ baseUrl, adminKey: connection.adminKey(baseUrl) });
      if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
        return { ok: false, reason: `GET /llmux/keys → ${listed.status}` };
      }
      const held = heldKeyIds(baseUrl);
      const rotatedAt = readUnheldRotations()?.[baseUrl] ?? {};
      const keys: UnheldTenantKey[] = [];
      for (const entry of listed.body.keys) {
        const row = unheldRow(entry, held);
        if (!row) continue;
        const at = rotatedAt[row.id];
        keys.push(typeof at === 'number' ? { ...row, rotatedAtMs: at } : row);
      }
      return { ok: true, keys };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /**
   * Rotate one llmux key this bot does not hold, at the current daemon: llmux keeps the id (usage history
   * continues) and issues a new secret, which is dropped here — sent to nobody, stored nowhere — so whoever holds the
   * old secret can no longer use it from another machine. Only a key {@link listUnheldTenantKeys} would list; a key this
   * bot holds has its own path ({@link retireHeldTenantKey}), and an admin key is never touched.
   *
   * Ordering: it takes the barrier (`_unheldRotation`) FIRST, so every issuance or rotation that has not started yet
   * waits behind it, then waits for the ones already running (and an earlier admin rotation) — a steady stream of new
   * issuances cannot keep it waiting. Never throws; never logs a secret.
   */
  async function rotateUnheldTenantKey(keyId: string): Promise<RotateUnheldTenantKeyResult> {
    if (!keyId.trim()) return 'refused';
    const earlier = _unheldRotation;
    const running = [..._inFlight.values()];
    let release: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    _unheldRotation = barrier;
    try {
      await Promise.allSettled([earlier, ...running]);
      return await rotateUnheldNow(keyId);
    } finally {
      if (_unheldRotation === barrier) _unheldRotation = null;
      release();
    }
  }

  async function rotateUnheldNow(keyId: string): Promise<RotateUnheldTenantKeyResult> {
    const baseUrl = currentBaseUrl();
    const target: ControlPlaneTarget = { baseUrl, adminKey: connection.adminKey(baseUrl) };
    let row: { id: string; name: string } | null;
    try {
      const listed = await llmuxGetKeys(target);
      if (listed.status !== 200 || !Array.isArray(listed.body?.keys)) {
        logger.warn('llmux unheld key rotation: listing failed', { keyId, status: listed.status });
        return 'failed';
      }
      row = unheldRow(
        listed.body.keys.find((entry) => entry?.id === keyId),
        heldKeyIds(baseUrl),
      );
    } catch (err) {
      logger.warn('llmux unheld key rotation: listing failed', { keyId, reason: (err as Error).message });
      return 'failed';
    }
    if (!row) return 'refused';
    let status: number;
    try {
      status = (await llmuxPost<unknown>(target, '/llmux/keys/rotate', { id: keyId })).status;
    } catch (err) {
      // Sent, but no answer: llmux may have rotated it. The tab says so rather than promising the old key still works.
      logger.warn('llmux unheld key rotation: no answer', { keyId, reason: (err as Error).message });
      _unconfirmedUnheld.set(`${baseUrl}\n${keyId}`, Date.now() + UNCONFIRMED_QUARANTINE_MS);
      return 'unconfirmed';
    }
    if (status === 404) return 'refused';
    if (status !== 200) {
      logger.warn('llmux unheld key rotation refused by llmux', { keyId, status });
      return 'failed';
    }
    // 200 is the rotation; the new secret in the body is not read — it goes to nobody.
    recordUnheldRotation(baseUrl, keyId, Date.now());
    logger.info('llmux key this bot does not hold rotated; its new secret was dropped', {
      keyId,
      name: row.name,
      baseUrl,
    });
    return 'rotated';
  }

  return {
    ensureTenantKey,
    storedTenantKey,
    rotateTenantKey,
    retireHeldTenantKey,
    checkTenantKey,
    describeTenantKey,
    planTenantKeyRotation,
    describeHeldTenantKeyUsage,
    listUnheldTenantKeys,
    rotateUnheldTenantKey,
    /** Forget everything held in memory; the next call loads the file again. For tests. */
    reset(): void {
      _state = null;
      _unread = null;
      _unsaved.clear();
      _negativeCache.clear();
      _inFlight.clear();
      _unheldRotation = null;
      _unconfirmedUnheld.clear();
    },
  };
}

export type TenantKeys = ReturnType<typeof createTenantKeys>;
