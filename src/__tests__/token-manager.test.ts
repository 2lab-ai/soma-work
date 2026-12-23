import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Contract tests for the AuthKey-v2 keyed TokenManager rewrite.
// All tests drive a tmpdir-backed CctStore so we avoid pulling env-paths side effects.

// Hoisted mocks — must be declared before the SUT is imported inside each test.
const refreshClaudeCredentialsMock = vi.hoisted(() => vi.fn());
const fetchUsageMock = vi.hoisted(() => vi.fn());
const fetchOAuthProfileMock = vi.hoisted(() => vi.fn());
const nextUsageBackoffMsMock = vi.hoisted(() =>
  vi.fn((ms: number | undefined) => (ms && ms > 0 ? ms * 2 : 2 * 60 * 1000)),
);

vi.mock('../oauth/refresher', async () => {
  const actual = await vi.importActual<typeof import('../oauth/refresher')>('../oauth/refresher');
  return {
    ...actual,
    refreshClaudeCredentials: refreshClaudeCredentialsMock,
  };
});

vi.mock('../oauth/usage', async () => {
  const actual = await vi.importActual<typeof import('../oauth/usage')>('../oauth/usage');
  return {
    ...actual,
    fetchUsage: fetchUsageMock,
    nextUsageBackoffMs: nextUsageBackoffMsMock,
  };
});

vi.mock('../oauth/profile', async () => {
  const actual = await vi.importActual<typeof import('../oauth/profile')>('../oauth/profile');
  return {
    ...actual,
    fetchOAuthProfile: fetchOAuthProfileMock,
  };
});

async function makeTmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'tm-test-'));
}

// Every fire-and-forget leg in TokenManager (the addSlot / attachOAuth /
// forceRefreshOAuth profile syncs and the attachOAuth usage fetch) enters
// through `refreshOAuthProfile` or `fetchAndStoreUsage`. importSut records each
// call's promise here, and afterEach settles them before deleting the tmp
// store. If a leftover write still holds the store lock when its directory is
// removed, a second leftover can recreate the directory and take the same lock
// path. proper-lockfile tracks held locks per path, so the first release then
// clears the second holder's entry, and the first holder's mtime-update timer
// fires 5s later into a missing directory: a stray lost-lock report during
// some later test.
const backgroundWork: Promise<unknown>[] = [];

function recordBackgroundWork(TokenManager: typeof import('../token-manager').TokenManager): void {
  const proto = TokenManager.prototype;
  const refreshOAuthProfile = proto.refreshOAuthProfile;
  proto.refreshOAuthProfile = function (this: typeof proto, ...args: Parameters<typeof refreshOAuthProfile>) {
    const p = refreshOAuthProfile.apply(this, args);
    backgroundWork.push(p);
    return p;
  };
  const fetchAndStoreUsage = proto.fetchAndStoreUsage;
  proto.fetchAndStoreUsage = function (this: typeof proto, ...args: Parameters<typeof fetchAndStoreUsage>) {
    const p = fetchAndStoreUsage.apply(this, args);
    backgroundWork.push(p);
    return p;
  };
}

async function settleBackgroundWork(): Promise<void> {
  // Settling one call can start another (the 401 retry paths), so loop until
  // nothing new was recorded.
  while (backgroundWork.length > 0) {
    await Promise.allSettled(backgroundWork.splice(0));
  }
}

// Mock gates a test holds closed. A test that fails or times out before its
// own release would leave a recorded call waiting on the gate, and the settle
// in afterEach would then hang until the hook timeout, hiding the real
// failure and skipping the tmp cleanup. afterEach opens every gate first.
const gateTeardowns: Array<() => void> = [];

function holdGate<T>(teardownValue: T): { promise: Promise<T>; release: (value: T) => void } {
  let release!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    release = r;
  });
  gateTeardowns.push(() => release(teardownValue));
  return { promise, release };
}

async function importSut() {
  vi.resetModules();
  const mod = await import('../token-manager');
  const storeMod = await import('../cct-store');
  recordBackgroundWork(mod.TokenManager);
  return { mod, storeMod };
}

const VALID_OAUTH_SCOPES = ['user:profile', 'user:inference'];

/**
 * Resolve the CURRENT active-slot access token via the new lease API.
 * Pre-#575 this was checked by asserting on `process.env.CLAUDE_CODE_OAUTH_TOKEN`
 * (mirrored via `mirrorToEnv`). That mirror was removed to close a cross-tenant
 * race; consumers now obtain the token through
 * `credentials-manager#ensureActiveSlotAuth`, which wraps the TokenManager
 * primitive and resolves `accessToken` + `release()`. We use the same seam in
 * tests so the assertions exercise the real contract.
 */
async function activeAccessToken(tm: import('../token-manager').TokenManager): Promise<string> {
  const { ensureActiveSlotAuth } = await import('../credentials-manager');
  const lease = await ensureActiveSlotAuth(tm, 'test:activeAccessToken');
  try {
    return lease.accessToken;
  } finally {
    await lease.release();
  }
}

function makeOAuthCreds(
  overrides: Partial<import('../oauth/refresher').OAuthCredentials> = {},
): import('../oauth/refresher').OAuthCredentials {
  return {
    accessToken: 'sk-ant-oat01-abc',
    refreshToken: 'sk-ant-ort01-xyz',
    expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
    scopes: [...VALID_OAUTH_SCOPES],
    ...overrides,
  };
}

describe('TokenManager (AuthKey v2, keyId-keyed)', () => {
  const originalEnv = { ...process.env };
  let tmp: string;

  beforeEach(async () => {
    vi.resetModules();
    refreshClaudeCredentialsMock.mockReset();
    fetchUsageMock.mockReset();
    fetchOAuthProfileMock.mockReset();
    nextUsageBackoffMsMock.mockClear();
    // Default profile fetch: resolve with a minimal shape so fire-and-forget
    // chains don't reject with "mock not implemented" and spam console.warn.
    fetchOAuthProfileMock.mockImplementation(async () => ({
      fetchedAt: Date.now(),
      email: 'test@example.com',
      rateLimitTier: 'default_claude_max_20x',
    }));
    // Default: echo back with extended expiry
    refreshClaudeCredentialsMock.mockImplementation(async (current: import('../oauth/refresher').OAuthCredentials) => ({
      ...current,
      accessToken: `${current.accessToken}-refreshed`,
      expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
    }));
    tmp = await makeTmp();
    process.env = { ...originalEnv };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN_LIST;
    process.env.SOMA_CCT_DISABLE_ENV_SEED = 'true';
  });

  afterEach(async () => {
    process.env = originalEnv;
    // A test that times out inside a fake-timer block never reaches its own
    // useRealTimers; the settle below needs real timers.
    vi.useRealTimers();
    // Open any gate the test left closed (see holdGate), then settle the
    // fire-and-forget profile syncs and usage fetches that can still be
    // running (see recordBackgroundWork) before deleting the store they
    // write to.
    for (const open of gateTeardowns.splice(0)) open();
    await settleBackgroundWork();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  // ── init: a store lock left behind by a crashed process ────

  describe('init with a leftover store lock', () => {
    const storePath = (): string => path.join(tmp, 'cct-store.json');

    /** A store an earlier run left in order: one healthy slot, which is the active one. */
    async function seedSettledStore(): Promise<import('../cct-store').CctStoreSnapshot> {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(storePath());
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      return store.load();
    }

    /** Run init on a fake clock (file I/O stays real) and report how long it took. */
    async function initOnFakeClock(whileWaiting?: () => Promise<void>): Promise<{ error?: unknown; waitedMs: number }> {
      const { mod, storeMod } = await importSut();
      const filePath = storePath();
      const tm = new mod.TokenManager(new storeMod.CctStore(filePath));
      await fs.mkdir(`${filePath}.lock`);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
      const startedAt = Date.now();
      let outcome: { error?: unknown; waitedMs: number } | undefined;
      const settle = (error?: unknown): void => {
        outcome = { error, waitedMs: Date.now() - startedAt };
      };
      tm.init().then(() => settle(), settle);
      while (!outcome) {
        // Step from timer to timer, so slow file I/O while waiting for the lock
        // does not add fake time.
        await vi.advanceTimersToNextTimerAsync();
        await whileWaiting?.();
        await new Promise((r) => setImmediate(r));
      }
      return outcome;
    }

    it('waits until the lock is stale instead of failing the boot', async () => {
      const { error, waitedMs } = await initOnFakeClock();
      expect(error).toBeUndefined();
      // Not taken before the stale window: the lock is waited out, never deleted.
      expect(waitedMs).toBeGreaterThan(29_000);
    });

    it('waits just the same when the store on disk needs no change', async () => {
      const before = await seedSettledStore();
      const { error, waitedMs } = await initOnFakeClock();
      expect(error).toBeUndefined();
      expect(waitedMs).toBeGreaterThan(29_000);
      const after = JSON.parse(await fs.readFile(storePath(), 'utf8'));
      expect(after.registry).toEqual(before.registry);
    });

    it('keeps the cooldowns of a legacy file that it renamed before it got the lock', async () => {
      const { registry } = await seedSettledStore();
      const cooldownUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const legacyPath = path.join(tmp, 'token-cooldowns.json');
      await fs.writeFile(legacyPath, JSON.stringify({ entries: [{ name: 'cct1', cooldownUntil }] }));
      const { error, waitedMs } = await initOnFakeClock();
      expect(error).toBeUndefined();
      expect(waitedMs).toBeGreaterThan(29_000);
      await expect(fs.stat(legacyPath)).rejects.toMatchObject({ code: 'ENOENT' });
      const after = JSON.parse(await fs.readFile(storePath(), 'utf8'));
      expect(after.state[registry.slots[0].keyId].cooldownUntil).toBe(cooldownUntil);
    });

    it('still fails when a live process keeps the lock fresh', async () => {
      const lockDir = path.join(tmp, 'cct-store.json.lock');
      const { error, waitedMs } = await initOnFakeClock(async () => {
        await fs.utimes(lockDir, new Date(), new Date());
      });
      expect(error).toMatchObject({ code: 'ELOCKED' });
      expect(waitedMs).toBeLessThan(41_000);
      await expect(fs.stat(lockDir)).resolves.toBeDefined();
    });
  });

  // ── addSlot ────────────────────────────────────────────────

  describe('addSlot', () => {
    it('adds a setup_token input as a cct/setup slot with ULID keyId + createdAt', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();

      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-xxxxxxxx' });
      expect(slot.keyId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(slot.kind).toBe('cct');
      if (slot.kind !== 'cct') throw new Error('expected cct slot');
      expect(slot.source).toBe('setup');
      expect(slot.name).toBe('cct1');
      expect(new Date(slot.createdAt).toString()).not.toBe('Invalid Date');

      const snap = await store.load();
      expect(snap.registry.slots).toHaveLength(1);
      expect(snap.state[slot.keyId]).toEqual({ authState: 'healthy', activeLeases: [] });
    });

    it('adds an oauth_credentials input as a cct/legacy-attachment slot with ToS ack on the attachment', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();

      const credentials = makeOAuthCreds();
      const slot = await tm.addSlot({
        name: 'ops',
        kind: 'oauth_credentials',
        credentials,
        acknowledgedConsumerTosRisk: true,
      });
      expect(slot.kind).toBe('cct');
      if (slot.kind !== 'cct') throw new Error('expected cct slot');
      expect(slot.source).toBe('legacy-attachment');
      if (slot.source !== 'legacy-attachment') throw new Error('expected legacy-attachment');
      expect(slot.oauthAttachment.accessToken).toBe(credentials.accessToken);
      expect(slot.oauthAttachment.acknowledgedConsumerTosRisk).toBe(true);
    });

    it('rejects oauth_credentials slot missing user:profile scope', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();

      await expect(
        tm.addSlot({
          name: 'bad',
          kind: 'oauth_credentials',
          credentials: makeOAuthCreds({ scopes: ['user:inference'] }),
          acknowledgedConsumerTosRisk: true,
        }),
      ).rejects.toThrow(/user:profile/);
    });

    it('auto-sets activeKeyId when first slot is added', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(slot.keyId);
      expect(await activeAccessToken(tm)).toBe('sk-ant-oat01-aaa');
    });

    it('two parallel addSlot calls with the same name — one wins, one throws NAME_IN_USE', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const results = await Promise.allSettled([
        tm.addSlot({ name: 'shared', kind: 'setup_token', value: 'sk-ant-oat01-aaa' }),
        tm.addSlot({ name: 'shared', kind: 'setup_token', value: 'sk-ant-oat01-bbb' }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as Array<PromiseRejectedResult>;
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0].reason as Error).message).toMatch(/^NAME_IN_USE:shared$/);
      const snap = await store.load();
      expect(snap.registry.slots.filter((s: any) => s.name === 'shared')).toHaveLength(1);
    });
  });

  // ── applyToken ─────────────────────────────────────────────

  describe('applyToken', () => {
    it('updates activeKeyId + surfaces new access token via lease for cct/setup slots', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'val-a' });
      const s2 = await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'val-b' });

      await tm.applyToken(s2.keyId);
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(s2.keyId);
      expect(await activeAccessToken(tm)).toBe('val-b');

      await tm.applyToken(s1.keyId);
      const snap2 = await store.load();
      expect(snap2.registry.activeKeyId).toBe(s1.keyId);
      expect(await activeAccessToken(tm)).toBe('val-a');
    });

    it('surfaces oauth_credentials accessToken via lease (legacy-attachment slot)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'setup-a' });
      const s2 = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'sk-ant-oat01-ooo' }),
        acknowledgedConsumerTosRisk: true,
      });
      void s1;
      await tm.applyToken(s2.keyId);
      expect(await activeAccessToken(tm)).toBe('sk-ant-oat01-ooo');
    });
  });

  // ── rotateToNext ───────────────────────────────────────────

  describe('rotateToNext', () => {
    it('rotates to next healthy slot (skips cooling/revoked/tombstoned/refresh_failed)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const s2 = await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });
      // Issue #673 — setup slots stay eligible even when their
      // attachment-scoped authState is 'revoked' (dispatch uses setupToken
      // unconditionally). Use a legacy-attachment slot here so the hard
      // gate still applies and we can assert the skip-on-revoked path.
      const s3 = await tm.addSlot({
        name: 'cct3',
        kind: 'oauth_credentials',
        credentials: {
          accessToken: 'sk-ant-oat01-v3',
          refreshToken: 'sk-ant-ort01-v3',
          expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
          scopes: [...VALID_OAUTH_SCOPES],
        },
        acknowledgedConsumerTosRisk: true,
      });
      const s4 = await tm.addSlot({ name: 'cct4', kind: 'setup_token', value: 'v4' });

      // s1 active. Mark s2 cooling, s3 revoked — expect rotate to s4.
      await store.mutate((snap) => {
        const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        snap.state[s2.keyId].cooldownUntil = future;
        snap.state[s3.keyId].authState = 'revoked';
      });
      const result = await tm.rotateToNext();
      expect(result).not.toBeNull();
      expect(result?.keyId).toBe(s4.keyId);
      const cur = tm.getActiveToken();
      expect(cur?.keyId).toBe(s4.keyId);
      expect(await activeAccessToken(tm)).toBe('v4');
      void s1;
    });

    it('returns null when no other slot available', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const result = await tm.rotateToNext();
      expect(result).toBeNull();
    });
  });

  // ── rotateOnRateLimit ──────────────────────────────────────

  describe('rotateOnRateLimit', () => {
    it('stamps rateLimitedAt + source + cooldownUntil on current, rotates to next', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const s2 = await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });

      const cooldownUntilMs = Date.now() + 60 * 60 * 1000;
      const cooldownUntil = new Date(cooldownUntilMs).toISOString();
      await tm.rotateOnRateLimit('limit hit', {
        source: 'response_header',
        cooldownMinutes: 60,
      });

      const snap = await store.load();
      expect(snap.state[s1.keyId].rateLimitedAt).toBeDefined();
      expect(snap.state[s1.keyId].rateLimitSource).toBe('response_header');
      expect(snap.state[s1.keyId].cooldownUntil).toBeDefined();
      // within 5 seconds of the computed cooldownUntil
      const actual = new Date(snap.state[s1.keyId].cooldownUntil as string).getTime();
      expect(Math.abs(actual - cooldownUntilMs)).toBeLessThan(5000);
      expect(snap.registry.activeKeyId).toBe(s2.keyId);
      void cooldownUntil;
    });

    it('does NOT overwrite rateLimitedAt on a second call within cooldown window', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });

      await tm.rotateOnRateLimit('first', { source: 'response_header', cooldownMinutes: 60 });
      const snap1 = await store.load();
      const firstAt = snap1.state[s1.keyId].rateLimitedAt;
      expect(firstAt).toBeDefined();

      // Simulate a second rate-limit hit for the same slot while still in cooldown.
      // We need to re-activate s1 to call rotate again.
      await tm.applyToken(s1.keyId);
      await tm.rotateOnRateLimit('second', { source: 'error_string', cooldownMinutes: 60 });
      const snap2 = await store.load();
      expect(snap2.state[s1.keyId].rateLimitedAt).toBe(firstAt);
    });

    it('defaults to 60 minute cooldown when cooldownMinutes omitted', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });

      const beforeMs = Date.now();
      await tm.rotateOnRateLimit('limit', { source: 'manual' });
      const snap = await store.load();
      const until = new Date(snap.state[s1.keyId].cooldownUntil as string).getTime();
      // ~60 min from "now"
      expect(until).toBeGreaterThan(beforeMs + 59 * 60 * 1000);
      expect(until).toBeLessThan(beforeMs + 61 * 60 * 1000);
    });

    it('recordRateLimitHint refreshes rateLimitedAt once it ages past the stale window (no cooldownUntil)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });

      // Seed a rate-limit hint with NO cooldownUntil (simulates a manual hint
      // or a response_header hint where cooldown was not parseable).
      await tm.recordRateLimitHint(s1.keyId, 'response_header');
      const firstAt = (await store.load()).state[s1.keyId].rateLimitedAt;
      expect(firstAt).toBeDefined();

      // Second hint a few seconds later — should NOT overwrite.
      await new Promise((r) => setTimeout(r, 5));
      await tm.recordRateLimitHint(s1.keyId, 'response_header');
      const secondAt = (await store.load()).state[s1.keyId].rateLimitedAt;
      expect(secondAt).toBe(firstAt);

      // Age the stored timestamp past the stale window (RATE_LIMIT_WINDOW_MS) by rewriting it.
      await store.mutate((snap) => {
        snap.state[s1.keyId].rateLimitedAt = new Date(Date.now() - (5 * 60 + 1) * 60 * 1000).toISOString();
      });

      await tm.recordRateLimitHint(s1.keyId, 'error_string');
      const thirdAt = (await store.load()).state[s1.keyId].rateLimitedAt as string;
      expect(new Date(thirdAt).getTime()).toBeGreaterThan(new Date(firstAt as string).getTime());
    });
  });

  // ── Leases ────────────────────────────────────────────────

  describe('lease lifecycle', () => {
    it('acquireLease on a healthy active slot appends a Lease with TTL', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });

      const beforeMs = Date.now();
      const lease = await tm.acquireLease('stream-executor:C1:t1', 60_000);
      expect(lease.leaseId).toBeTruthy();
      expect(lease.ownerTag).toBe('stream-executor:C1:t1');
      const ttl = new Date(lease.expiresAt).getTime() - beforeMs;
      expect(ttl).toBeGreaterThan(59_000);
      expect(ttl).toBeLessThan(61_000);

      const snap = await store.load();
      expect(snap.state[s1.keyId].activeLeases).toHaveLength(1);
      expect(snap.state[s1.keyId].activeLeases[0].leaseId).toBe(lease.leaseId);
    });

    it('heartbeatLease extends expiresAt', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const lease = await tm.acquireLease('svc', 2_000);
      const firstExp = new Date(lease.expiresAt).getTime();

      await new Promise((r) => setTimeout(r, 50));
      await tm.heartbeatLease(lease.leaseId);
      const snap = await store.load();
      const active = snap.registry.activeKeyId;
      if (!active) throw new Error('active missing');
      const newExp = new Date(snap.state[active].activeLeases[0].expiresAt).getTime();
      expect(newExp).toBeGreaterThan(firstExp);
    });

    it('heartbeatLease rejects unknown leaseId', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      await expect(tm.heartbeatLease('nonexistent')).rejects.toThrow();
    });

    it('releaseLease removes the lease; idempotent', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const lease = await tm.acquireLease('svc', 60_000);
      await tm.releaseLease(lease.leaseId);
      await tm.releaseLease(lease.leaseId); // idempotent
      const snap = await store.load();
      expect(snap.state[s1.keyId].activeLeases).toHaveLength(0);
    });

    it('reapExpiredLeases removes leases whose expiresAt < now', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      // Manually inject an expired lease
      await store.mutate((snap) => {
        snap.state[s1.keyId].activeLeases = [
          {
            leaseId: 'stale',
            ownerTag: 'x',
            acquiredAt: new Date(Date.now() - 60_000).toISOString(),
            expiresAt: new Date(Date.now() - 1_000).toISOString(),
          },
        ];
      });
      await tm.reapExpiredLeases();
      const snap = await store.load();
      expect(snap.state[s1.keyId].activeLeases).toHaveLength(0);
    });

    it('acquireLease throws when no healthy slot exists', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await expect(tm.acquireLease('svc', 60_000)).rejects.toThrow();
    });
  });

  // ── removeSlot + tombstone/drain ───────────────────────────

  describe('removeSlot', () => {
    it('fully removes a slot that has no active leases', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const s2 = await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });
      const result = await tm.removeSlot(s2.keyId);
      expect(result.removed).toBe(true);
      const snap = await store.load();
      expect(snap.registry.slots).toHaveLength(1);
      expect(snap.state[s2.keyId]).toBeUndefined();
      expect(snap.registry.activeKeyId).toBe(s1.keyId);
    });

    it('tombstones a slot that has active leases; reaper later fully removes it', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const s2 = await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });
      await tm.applyToken(s1.keyId);
      const lease = await tm.acquireLease('svc', 60_000);

      const result = await tm.removeSlot(s1.keyId);
      expect(result.removed).toBe(false);
      expect(result.pendingDrain).toBe(true);

      let snap = await store.load();
      expect(snap.state[s1.keyId].tombstoned).toBe(true);
      // active should be rotated away from tombstoned
      expect(snap.registry.activeKeyId).toBe(s2.keyId);

      // Release the lease, then run reaper
      await tm.releaseLease(lease.leaseId);
      await tm.reapExpiredLeases();
      snap = await store.load();
      expect(snap.registry.slots.find((s) => s.keyId === s1.keyId)).toBeUndefined();
      expect(snap.state[s1.keyId]).toBeUndefined();
    });

    it('force removes a slot even with active leases', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      const s2 = await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });
      const lease = await tm.acquireLease('svc', 60_000);
      void lease;
      const result = await tm.removeSlot(s2.keyId, { force: true });
      // lease was on active s2 (no rotation during addSlot for s2 since s1 was first)
      // re-read and assert s2 is gone
      void result;
      const snap = await store.load();
      expect(snap.registry.slots.find((s) => s.keyId === s2.keyId)).toBeUndefined();
    });
  });

  // ── renameSlot ────────────────────────────────────────────

  describe('renameSlot', () => {
    it('updates name in the registry', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      await tm.renameSlot(s1.keyId, 'production');
      const snap = await store.load();
      expect(snap.registry.slots[0].name).toBe('production');
    });
  });

  // ── getValidAccessToken ───────────────────────────────────

  describe('getValidAccessToken', () => {
    it('returns the setupToken value directly for cct/setup slots without attachment', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'a', kind: 'setup_token', value: 'sk-ant-oat01-xyz' });
      const token = await tm.getValidAccessToken(s.keyId, 'dispatch');
      expect(token).toBe('sk-ant-oat01-xyz');
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
    });

    it('returns current accessToken without refresh when expiresAtMs > now + 7h', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({
          accessToken: 'sk-ant-oat01-fresh',
          expiresAtMs: Date.now() + 12 * 60 * 60 * 1000,
        }),
        acknowledgedConsumerTosRisk: true,
      });
      const token = await tm.getValidAccessToken(s.keyId, 'dispatch');
      expect(token).toBe('sk-ant-oat01-fresh');
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
    });

    it('triggers refresh when expiresAtMs < now + 7h and persists new creds on the attachment', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({
          accessToken: 'sk-ant-oat01-stale',
          expiresAtMs: Date.now() + 60 * 60 * 1000,
        }),
        acknowledgedConsumerTosRisk: true,
      });
      const token = await tm.getValidAccessToken(s.keyId, 'dispatch');
      expect(token).toBe('sk-ant-oat01-stale-refreshed');
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(1);

      const snap = await store.load();
      const slot = snap.registry.slots[0];
      if (slot.kind !== 'cct') throw new Error('expected cct slot');
      expect(slot.oauthAttachment?.accessToken).toBe('sk-ant-oat01-stale-refreshed');
      expect(slot.oauthAttachment?.acknowledgedConsumerTosRisk).toBe(true);
    });

    it('dedupes 10 concurrent refreshes to a single refresh call', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({
          accessToken: 'sk-ant-oat01-stale',
          expiresAtMs: Date.now() + 60 * 60 * 1000,
        }),
        acknowledgedConsumerTosRisk: true,
      });
      let resolveRefresh: (v: import('../oauth/refresher').OAuthCredentials) => void = () => {};
      const refreshPromise = new Promise<import('../oauth/refresher').OAuthCredentials>((resolve) => {
        resolveRefresh = resolve;
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockImplementation(
        async (_current: import('../oauth/refresher').OAuthCredentials) => {
          return refreshPromise;
        },
      );

      const p = Promise.all(Array.from({ length: 10 }, () => tm.getValidAccessToken(s.keyId, 'dispatch')));
      // Give refreshes a microtask to register into the dedupe map
      await new Promise((r) => setTimeout(r, 10));
      resolveRefresh({
        accessToken: 'sk-ant-oat01-new',
        refreshToken: 'sk-ant-ort01-new',
        expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
        scopes: VALID_OAUTH_SCOPES,
      });
      const results = await p;
      expect(results.every((t) => t === 'sk-ant-oat01-new')).toBe(true);
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(1);
    });

    it('401 from refresh → authState=refresh_failed', async () => {
      const { mod, storeMod } = await importSut();
      const { OAuthRefreshError } = await import('../oauth/refresher');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ expiresAtMs: Date.now() + 60 * 1000 }),
        acknowledgedConsumerTosRisk: true,
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockRejectedValue(new OAuthRefreshError(401, '', 'unauthorized'));
      await expect(tm.getValidAccessToken(s.keyId, 'dispatch')).rejects.toThrow();
      const snap = await store.load();
      expect(snap.state[s.keyId].authState).toBe('refresh_failed');
    });

    it('403 from refresh → authState=revoked', async () => {
      const { mod, storeMod } = await importSut();
      const { OAuthRefreshError } = await import('../oauth/refresher');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ expiresAtMs: Date.now() + 60 * 1000 }),
        acknowledgedConsumerTosRisk: true,
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockRejectedValue(new OAuthRefreshError(403, '', 'forbidden'));
      await expect(tm.getValidAccessToken(s.keyId, 'dispatch')).rejects.toThrow();
      const snap = await store.load();
      expect(snap.state[s.keyId].authState).toBe('revoked');
    });
  });

  // ── fetchAndStoreUsage ────────────────────────────────────

  describe('fetchAndStoreUsage', () => {
    it('honours nextUsageFetchAllowedAt (returns null when too early)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      await store.mutate((snap) => {
        snap.state[s.keyId].nextUsageFetchAllowedAt = new Date(Date.now() + 60_000).toISOString();
      });
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).toBeNull();
      expect(fetchUsageMock).not.toHaveBeenCalled();
    });

    it('persists usage snapshot on success', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 50, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).not.toBeNull();
      // #701 — percent-form stored verbatim.
      expect(result?.sevenDay?.utilization).toBe(50);
      const snap = await store.load();
      expect(snap.state[s.keyId].usage?.sevenDay?.utilization).toBe(50);
      expect(snap.state[s.keyId].lastUsageFetchedAt).toBeDefined();
    });

    // ── #876 — Usage refresh clears stale cooldown ──────────────
    //
    // Anthropic's /api/oauth/usage endpoint is ground truth: when fresh
    // `sevenDay.utilization < 100` lands on a slot, the slot demonstrably has
    // capacity left and is NOT actually in cooldown — any persisted
    // `cooldownUntil` is stale (either a one-off 429 that's now reset, or a
    // legacy `inferred_shared` mark from #804 that never matched a real
    // upstream limit). Clear the cooldown fields so the slot becomes
    // eligible again on the next pick.
    it('#876: fresh usage with sevenDay.utilization < 100 clears stale cooldown fields', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Pre-seed a stale cooldown — matches the prod state we observed where
      // siblings carry a future cooldownUntil but their actual utilization is
      // single-digit (so they aren't really rate-limited).
      const staleCooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const staleRateLimitedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      await store.mutate((snap) => {
        snap.state[s.keyId].cooldownUntil = staleCooldown;
        snap.state[s.keyId].rateLimitedAt = staleRateLimitedAt;
        snap.state[s.keyId].rateLimitSource = 'error_string';
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 8, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).not.toBeNull();
      const snap = await store.load();
      // Cooldown cleared because the slot has 92% capacity remaining — it
      // isn't actually rate-limited anymore.
      expect(snap.state[s.keyId].cooldownUntil).toBeUndefined();
      expect(snap.state[s.keyId].rateLimitedAt).toBeUndefined();
      expect(snap.state[s.keyId].rateLimitSource).toBeUndefined();
      // Usage snapshot still persisted.
      expect(snap.state[s.keyId].usage?.sevenDay?.utilization).toBe(8);
    });

    it('#876: fresh usage with sevenDay.utilization === 100 preserves cooldown (slot really is capped)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      const realCooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await store.mutate((snap) => {
        snap.state[s.keyId].cooldownUntil = realCooldown;
        snap.state[s.keyId].rateLimitedAt = new Date().toISOString();
        snap.state[s.keyId].rateLimitSource = 'error_string';
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      await tm.fetchAndStoreUsage(s.keyId);
      const snap = await store.load();
      expect(snap.state[s.keyId].cooldownUntil).toBe(realCooldown);
      expect(snap.state[s.keyId].rateLimitSource).toBe('error_string');
    });

    it('#878: fresh usage with a low sevenDay clears cooldown — a 5-hour window is no longer read (2026-11)', async () => {
      // #878 once treated an absent five_hour window as 0%. There is no 5-hour
      // window since 2026-11: the weekly window alone decides.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      const cooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await store.mutate((snap) => {
        snap.state[s.keyId].cooldownUntil = cooldown;
        snap.state[s.keyId].rateLimitedAt = new Date().toISOString();
        snap.state[s.keyId].rateLimitSource = 'error_string';
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 7, resetsAt: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      await tm.fetchAndStoreUsage(s.keyId);
      const snap = await store.load();
      // Cooldown cleared — sevenDay 7% is below saturation → stale cooldown.
      expect(snap.state[s.keyId].cooldownUntil).toBeUndefined();
      expect(snap.state[s.keyId].rateLimitedAt).toBeUndefined();
      expect(snap.state[s.keyId].rateLimitSource).toBeUndefined();
    });

    it('#878: fresh usage with no window at all clears cooldown', async () => {
      // The other corner case: Anthropic returns a payload with no usage
      // windows at all. We treat this as "no evidence of saturation" → clear.
      // If the slot really is rate-limited it'll 429 again on the next call
      // and rotateOnRateLimit will re-mark it.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      const cooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await store.mutate((snap) => {
        snap.state[s.keyId].cooldownUntil = cooldown;
        snap.state[s.keyId].rateLimitedAt = new Date().toISOString();
        snap.state[s.keyId].rateLimitSource = 'error_string';
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: { fetchedAt: new Date().toISOString() },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      await tm.fetchAndStoreUsage(s.keyId);
      const snap = await store.load();
      expect(snap.state[s.keyId].cooldownUntil).toBeUndefined();
      expect(snap.state[s.keyId].rateLimitedAt).toBeUndefined();
      expect(snap.state[s.keyId].rateLimitSource).toBeUndefined();
    });

    it('#878: fresh usage with sevenDay === 100 preserves cooldown (weekly cap is a real signal)', async () => {
      // A slot that hit the 7-day cap really IS rate-limited. Don't clear under that condition — the operator (or the
      // upstream API) should see the cooldown stay until the weekly window
      // resets.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      const cooldown = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await store.mutate((snap) => {
        snap.state[s.keyId].cooldownUntil = cooldown;
        snap.state[s.keyId].rateLimitedAt = new Date().toISOString();
        snap.state[s.keyId].rateLimitSource = 'error_string';
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 100, resetsAt: new Date(Date.now() + 7 * 24 * 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      await tm.fetchAndStoreUsage(s.keyId);
      const snap = await store.load();
      expect(snap.state[s.keyId].cooldownUntil).toBe(cooldown);
      expect(snap.state[s.keyId].rateLimitSource).toBe('error_string');
    });

    it('401 → refresh → retry once → success', async () => {
      const { mod, storeMod } = await importSut();
      const { UsageFetchError } = await import('../oauth/usage');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ expiresAtMs: Date.now() + 60 * 1000 }),
        acknowledgedConsumerTosRisk: true,
      });
      fetchUsageMock.mockRejectedValueOnce(new UsageFetchError(401, '', 'unauth'));
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 10, resetsAt: new Date().toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 120_000,
      });
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).not.toBeNull();
      expect(refreshClaudeCredentialsMock).toHaveBeenCalled();
    });

    it('403 → markAuthState revoked', async () => {
      const { mod, storeMod } = await importSut();
      const { UsageFetchError } = await import('../oauth/usage');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      fetchUsageMock.mockRejectedValueOnce(new UsageFetchError(403, '', 'forbidden'));
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).toBeNull();
      const snap = await store.load();
      expect(snap.state[s.keyId].authState).toBe('revoked');
    });

    it('429 → bumps nextUsageFetchAllowedAt via backoff', async () => {
      const { mod, storeMod } = await importSut();
      const { UsageFetchError } = await import('../oauth/usage');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      fetchUsageMock.mockRejectedValueOnce(new UsageFetchError(429, '', 'too many'));
      const beforeMs = Date.now();
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).toBeNull();
      const snap = await store.load();
      const next = snap.state[s.keyId].nextUsageFetchAllowedAt;
      expect(next).toBeDefined();
      const nextMs = new Date(next as string).getTime();
      expect(nextMs).toBeGreaterThan(beforeMs);
    });
  });

  // ── markAuthState ──────────────────────────────────────────

  describe('markAuthState', () => {
    it('updates authState for a slot', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      await tm.markAuthState(s.keyId, 'revoked');
      const snap = await store.load();
      expect(snap.state[s.keyId].authState).toBe('revoked');
    });
  });

  // ── listTokens + getActiveToken ────────────────────────────

  describe('listTokens / getActiveToken', () => {
    it('returns slot summaries with derived status', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'v1' });
      await tm.addSlot({ name: 'cct2', kind: 'setup_token', value: 'v2' });
      await tm.markAuthState(s1.keyId, 'revoked');
      const list = tm.listTokens();
      expect(list).toHaveLength(2);
      const revoked = list.find((t) => t.keyId === s1.keyId);
      expect(revoked?.status).toContain('revoked');

      const active = tm.getActiveToken();
      expect(active?.keyId).toBe(s1.keyId);
    });
  });

  // ── Legacy env seeding ─────────────────────────────────────

  describe('legacy env seeding', () => {
    it('seeds slots from CLAUDE_CODE_OAUTH_TOKEN_LIST', async () => {
      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'false';
      process.env.CLAUDE_CODE_OAUTH_TOKEN_LIST = 'ai2:sk-ant-oat01-a,ai3:sk-ant-oat01-b';
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.cooldownsRestored;
      const snap = await store.load();
      expect(snap.registry.slots).toHaveLength(2);
      expect(snap.registry.slots[0].name).toBe('ai2');
      expect(snap.registry.slots[1].name).toBe('ai3');
      const first = snap.registry.slots[0];
      if (first.kind !== 'cct' || first.source !== 'setup') throw new Error('expected cct/setup');
      expect(first.setupToken).toBe('sk-ant-oat01-a');
      expect(snap.registry.activeKeyId).toBe(first.keyId);
    });

    it('falls back to cctN names when name: omitted', async () => {
      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'false';
      process.env.CLAUDE_CODE_OAUTH_TOKEN_LIST = 'sk-ant-oat01-a,sk-ant-oat01-b';
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const snap = await store.load();
      expect(snap.registry.slots.map((s) => s.name)).toEqual(['cct1', 'cct2']);
    });

    it('falls back to CLAUDE_CODE_OAUTH_TOKEN when list not set', async () => {
      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'false';
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN_LIST;
      process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-only';
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const snap = await store.load();
      expect(snap.registry.slots).toHaveLength(1);
      expect(snap.registry.slots[0].name).toBe('legacy');
    });

    it('skips seeding when SOMA_CCT_DISABLE_ENV_SEED=true', async () => {
      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'true';
      process.env.CLAUDE_CODE_OAUTH_TOKEN_LIST = 'sk-ant-oat01-a';
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const snap = await store.load();
      expect(snap.registry.slots).toHaveLength(0);
    });

    it('sets activeKeyId when registry has slots but no active (e.g. after load)', async () => {
      // Pre-populate the store WITHOUT activeKeyId, then init and expect it to self-heal.
      const storePath = path.join(tmp, 'cct-store.json');
      const { storeMod } = await importSut();
      const bootstrap = new storeMod.CctStore(storePath);
      await bootstrap.mutate((snap) => {
        const keyId = '01HZZZAAAA0000000000000111';
        snap.registry.slots.push({
          kind: 'cct',
          source: 'setup',
          keyId,
          name: 'preexisting',
          setupToken: 'sk-ant-oat01-zzz',
          createdAt: new Date().toISOString(),
        });
        snap.state[keyId] = { authState: 'healthy', activeLeases: [] };
      });

      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'true';
      const { mod } = await importSut();
      const store = new storeMod.CctStore(storePath);
      const tm = new mod.TokenManager(store);
      await tm.init();
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe('01HZZZAAAA0000000000000111');
      expect(await activeAccessToken(tm)).toBe('sk-ant-oat01-zzz');
    });
  });

  // ── Legacy token-cooldowns.json migration round-trip ──────

  describe('token-cooldowns.json migration round-trip', () => {
    it('applies legacy cooldowns to seeded slots by name', async () => {
      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'false';
      process.env.CLAUDE_CODE_OAUTH_TOKEN_LIST = 'ai2:sk-ant-oat01-a,ai3:sk-ant-oat01-b';
      const legacyPath = path.join(tmp, 'token-cooldowns.json');
      const cooldownUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      // Use the 'cooldowns' map shape
      await fs.writeFile(legacyPath, JSON.stringify({ cooldowns: { ai2: { until: cooldownUntil } } }), 'utf-8');

      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.cooldownsRestored;

      const snap = await store.load();
      const ai2Slot = snap.registry.slots.find((s) => s.name === 'ai2');
      if (!ai2Slot) throw new Error('ai2 slot missing');
      expect(snap.state[ai2Slot.keyId].cooldownUntil).toBe(cooldownUntil);

      // The legacy file should have been renamed by the migrator
      const siblings = await fs.readdir(tmp);
      expect(siblings.find((e) => e.startsWith('token-cooldowns.json.migrated.'))).toBeTruthy();
    });
  });

  // ── getTokenManager factory ────────────────────────────────

  describe('getTokenManager', () => {
    it('returns a singleton instance', async () => {
      const { mod } = await importSut();
      const a = mod.getTokenManager();
      const b = mod.getTokenManager();
      expect(a).toBe(b);
    });
  });

  // ── T1/T2: addSlot api_key (Z3) ────────────────────────────

  describe('addSlot api_key (Z3 — store-only, not runtime-selectable)', () => {
    it('T1: persists an api_key slot with kind="api_key" and does NOT auto-elect it as active', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'commercial-1',
        kind: 'api_key',
        value: 'sk-ant-api03-xxxxxxxxxxxx',
      });
      expect(slot.kind).toBe('api_key');
      if (slot.kind !== 'api_key') throw new Error('expected api_key');
      expect(slot.value).toBe('sk-ant-api03-xxxxxxxxxxxx');
      expect(slot.keyId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      const snap = await store.load();
      expect(snap.registry.slots).toHaveLength(1);
      // activeKeyId must NOT have been auto-set to an api_key slot.
      expect(snap.registry.activeKeyId).toBeUndefined();
    });

    it('T2: rejects api_key values that do not match the sk-ant-api03- regex', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await expect(tm.addSlot({ name: 'bad', kind: 'api_key', value: 'not-an-api-key' })).rejects.toThrow(
        /sk-ant-api03/,
      );
      await expect(tm.addSlot({ name: 'bad2', kind: 'api_key', value: 'sk-ant-api03-' })).rejects.toThrow(
        /sk-ant-api03/,
      );
    });

    it('T1b: api_key does not auto-elect even when no CCT slots exist, but a later CCT slot does', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const apiSlot = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      let snap = await store.load();
      expect(snap.registry.activeKeyId).toBeUndefined();
      const cctSlot = await tm.addSlot({ name: 'cct', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(cctSlot.keyId);
      expect(snap.registry.activeKeyId).not.toBe(apiSlot.keyId);
    });
  });

  // ── T6/T6b: fetchUsageForAllAttached + per-key dedupe (Z1) ─

  describe('fetchUsageForAllAttached (Z1 — /cct usage-on-open fan-out)', () => {
    it('T6: fans out usage fetch only for OAuth-attached CCT slots (skips api_key + bare-setup)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const apiSlot = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      const bareSetup = await tm.addSlot({ name: 'bare', kind: 'setup_token', value: 'sk-ant-oat01-xxx' });
      const attached1 = await tm.addSlot({
        name: 'oauth1',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'sk-ant-oat01-a1' }),
        acknowledgedConsumerTosRisk: true,
      });
      const attached2 = await tm.addSlot({
        name: 'oauth2',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'sk-ant-oat01-a2' }),
        acknowledgedConsumerTosRisk: true,
      });
      fetchUsageMock.mockReset();
      fetchUsageMock.mockImplementation(async () => ({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 30, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      }));
      const results = await tm.fetchUsageForAllAttached({ timeoutMs: 5000 });
      expect(Object.keys(results).sort()).toEqual([attached1.keyId, attached2.keyId].sort());
      expect(results[apiSlot.keyId]).toBeUndefined();
      expect(results[bareSetup.keyId]).toBeUndefined();
      expect(fetchUsageMock).toHaveBeenCalledTimes(2);
    });

    it('T6b: usageFetchInFlight dedupes parallel fetchAndStoreUsage calls for the same keyId', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Block the upstream until we signal, so 5 concurrent calls observe
      // the dedupe map (all queue on the same in-flight Promise).
      const { promise: upstream, release: resolveFetch } = holdGate<unknown>(null);
      fetchUsageMock.mockReset();
      fetchUsageMock.mockImplementation(async () => upstream);
      const parallel = Promise.all(Array.from({ length: 5 }, () => tm.fetchAndStoreUsage(s.keyId)));
      // Give the first call a microtask to land in the in-flight map.
      await new Promise((r) => setTimeout(r, 10));
      resolveFetch({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 50, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      const results = await parallel;
      expect(results.every((r) => r?.sevenDay?.utilization === 50)).toBe(true);
      // Critical assertion: upstream fetch hit at most once thanks to dedupe.
      expect(fetchUsageMock).toHaveBeenCalledTimes(1);
    });

    it('T6c: fetchUsageForAllAttached timeout returns partial results without blocking longer than timeoutMs', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Make the upstream never resolve within the test window. It is released
      // after the assertions so afterEach can settle the per-slot fetch.
      const { promise: usageHeld, release: releaseUsage } = holdGate<null>(null);
      fetchUsageMock.mockReset();
      fetchUsageMock.mockImplementation(async () => usageHeld);
      const t0 = Date.now();
      const results = await tm.fetchUsageForAllAttached({ timeoutMs: 60 });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(500); // did NOT block indefinitely
      // Best-effort: no keys will have landed yet.
      expect(Object.keys(results).length === 0 || Object.values(results).every((v) => v === null)).toBe(true);
      releaseUsage(null);
    });
  });

  // ── T3-T5c: attachOAuth / detachOAuth (Z2) ─────────────────

  describe('attachOAuth / detachOAuth (Z2 — setup-source only)', () => {
    it('T3: attachOAuth on a setup-source slot sets oauthAttachment, keeps source="setup", re-validates scopes', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'setup-a', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const creds = makeOAuthCreds({ accessToken: 'sk-ant-oat01-attach' });
      await tm.attachOAuth(slot.keyId, creds, true);
      const snap = await store.load();
      const updated = snap.registry.slots.find((s) => s.keyId === slot.keyId);
      if (!updated || updated.kind !== 'cct' || updated.source !== 'setup') {
        throw new Error('expected setup-source cct slot');
      }
      expect(updated.source).toBe('setup');
      expect(updated.oauthAttachment?.accessToken).toBe('sk-ant-oat01-attach');
      expect(updated.oauthAttachment?.acknowledgedConsumerTosRisk).toBe(true);
      // Issue #673 — even though the attachment landed, the dispatch path
      // must still surface the 1-year setupToken, not the 1h OAuth access.
      expect(await tm.getValidAccessToken(slot.keyId, 'dispatch')).toBe('sk-ant-oat01-aaa');
    });

    it('T4: attachOAuth with insufficient scopes (missing user:profile) rejects', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'setup-a', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const badCreds = makeOAuthCreds({ scopes: ['user:inference'] });
      await expect(tm.attachOAuth(slot.keyId, badCreds, true)).rejects.toThrow(/user:profile/);
    });

    it('T4b: attachOAuth requires ack=true', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'setup-a', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      await expect(tm.attachOAuth(slot.keyId, makeOAuthCreds(), false as any)).rejects.toThrow(/ack/);
    });

    it('T5: detachOAuth on a setup-source slot with attachment clears oauthAttachment + usage cache', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'setup-a', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      await tm.attachOAuth(slot.keyId, makeOAuthCreds(), true);
      // Seed some usage state so detach clears it.
      await store.mutate((snap) => {
        snap.state[slot.keyId] = {
          ...(snap.state[slot.keyId] ?? { authState: 'healthy', activeLeases: [] }),
          usage: {
            fetchedAt: new Date().toISOString(),
            sevenDay: { utilization: 42, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
          },
          lastUsageFetchedAt: new Date().toISOString(),
        };
      });
      await tm.detachOAuth(slot.keyId);
      const snap = await store.load();
      const after = snap.registry.slots.find((s) => s.keyId === slot.keyId);
      if (!after || after.kind !== 'cct' || after.source !== 'setup') throw new Error('expected setup cct');
      expect(after.oauthAttachment).toBeUndefined();
      expect(snap.state[slot.keyId]?.usage).toBeUndefined();
      expect(snap.state[slot.keyId]?.lastUsageFetchedAt).toBeUndefined();
    });

    it('T5b: detachOAuth on a legacy-attachment slot throws (mandatory-attachment arm)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'legacy',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      await expect(tm.detachOAuth(slot.keyId)).rejects.toThrow(/legacy-attachment/);
    });

    it('T5c: attachOAuth on an api_key slot throws', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      await expect(tm.attachOAuth(slot.keyId, makeOAuthCreds(), true)).rejects.toThrow(/slot kind must be cct/);
    });

    it('T5d: detachOAuth on an api_key slot throws (no attachment surface)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      await expect(tm.detachOAuth(slot.keyId)).rejects.toThrow(/api_key slots have no attachment/);
    });

    // ── Codex P0 fix #3: authState reset on attach/detach ──────
    it('T5e: attachOAuth resets stale authState=refresh_failed to healthy (Codex P0 fix #3)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      // Simulate a stale refresh_failed mark from a prior attachment cycle.
      await tm.markAuthState(slot.keyId, 'refresh_failed');
      let snap = await store.load();
      expect(snap.state[slot.keyId].authState).toBe('refresh_failed');
      // Attach fresh creds — the reset MUST clear the stale mark so the
      // slot is eligible again in isEligible().
      await tm.attachOAuth(slot.keyId, makeOAuthCreds(), true);
      snap = await store.load();
      expect(snap.state[slot.keyId].authState).toBe('healthy');
    });

    it('T5f: detachOAuth clears stale authState=revoked to healthy (Codex P0 fix #3)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      await tm.attachOAuth(slot.keyId, makeOAuthCreds(), true);
      // Mark revoked as if a 403 fired mid-lifecycle.
      await tm.markAuthState(slot.keyId, 'revoked');
      await tm.detachOAuth(slot.keyId);
      const snap = await store.load();
      // With no attachment, the revoked mark is meaningless; must reset.
      expect(snap.state[slot.keyId].authState).toBe('healthy');
      expect((snap.registry.slots[0] as any).oauthAttachment).toBeUndefined();
    });

    // ── Codex P0 fix #3: in-flight writer race guards ──────────
    it('T5g: fetchAndStoreUsage drops snapshot when detach lands before persist (Codex P0 fix #3)', async () => {
      // Race scenario:
      //   1. fetchAndStoreUsage(keyId) enters #doFetchAndStoreUsage, calls
      //      upstream fetchUsage (mocked to stall on an explicit gate).
      //   2. Before the persist mutate runs, detachOAuth(keyId) lands.
      //   3. Persist must NOT write ANY state onto the now-detached slot —
      //      otherwise the next card open renders stale percentages.
      //
      // Tightened from the initial T5g (Codex test-review feedback):
      //   • Explicit `started` handshake proves the upstream fetch was
      //     genuinely in flight before detach ran (setImmediate alone is not
      //     a guarantee that the mock was entered).
      //   • Post-detach snapshot is captured and deep-compared to the final
      //     post-release snapshot — any persist-side leak of state onto the
      //     detached slot, not just `usage`, fails the test.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      await tm.attachOAuth(slot.keyId, makeOAuthCreds(), true);
      // Explicit two-promise handshake: the mock signals `started` on entry
      // so the test can await it before proceeding to detach, and stalls on
      // `fetchGate` so the race window is large and deterministic.
      const { promise: fetchGate, release: releaseFetch } = holdGate<void>(undefined);
      let signalStarted!: () => void;
      const startedPromise = new Promise<void>((r) => {
        signalStarted = r;
      });
      fetchUsageMock.mockImplementationOnce(async () => {
        signalStarted();
        await fetchGate;
        return {
          snapshot: {
            fetchedAt: '2026-04-19T00:00:00Z',
            sevenDay: { utilization: 50, resetsAt: '2026-04-19T05:00:00Z' },
          },
          nextFetchAllowedAtMs: Date.now() + 60_000,
        };
      });
      const usagePromise = tm.fetchAndStoreUsage(slot.keyId);
      // Proof-of-in-flight: wait for the mock to enter BEFORE detach. This
      // makes the race deterministic — without this barrier, a regression
      // where detach happens before fetch starts would trivially pass.
      await startedPromise;
      await tm.detachOAuth(slot.keyId);
      // Snapshot the post-detach state; the post-release snapshot MUST match
      // this exactly — any mutation by the stale persist corrupts the test.
      const postDetachSnap = structuredClone(await store.load());
      releaseFetch();
      await usagePromise;
      const finalSnap = await store.load();
      // WHOLE-SNAPSHOT equality (Codex v2 tightening). `mutate` always bumps
      // revision on commit — even when the guarded callback is a no-op —
      // so we normalize revision before comparing the data shape. Every
      // other field (registry, state, version) must be byte-identical; a
      // stale persist touching anything outside slots[0] / state[keyId]
      // would still fail this assertion.
      const normalize = <T extends { revision: number }>(s: T): T => ({ ...s, revision: 0 });
      expect(normalize(finalSnap)).toEqual(normalize(postDetachSnap));
      // Spot-checks that pinpoint the two most common regression modes.
      expect(finalSnap.state[slot.keyId]?.usage).toBeUndefined();
      expect((finalSnap.registry.slots[0] as any).oauthAttachment).toBeUndefined();
    });

    it('T5h: refreshAccessToken does NOT resurrect attachment when detach lands mid-refresh (Codex P0 fix #3)', async () => {
      // Same structure as T5g, but for the refresh pipeline. The refresh
      // persist MUST NOT overwrite any detached-slot field after stale
      // credentials resolve.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      await tm.attachOAuth(slot.keyId, makeOAuthCreds({ expiresAtMs: Date.now() - 60_000 }), true);
      const { promise: refreshGate, release: releaseRefresh } = holdGate<void>(undefined);
      let signalStarted!: () => void;
      const startedPromise = new Promise<void>((r) => {
        signalStarted = r;
      });
      refreshClaudeCredentialsMock.mockImplementationOnce(async (current: any) => {
        signalStarted();
        await refreshGate;
        return {
          ...current,
          accessToken: `${current.accessToken}-refreshed`,
          expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
        };
      });
      const refreshPromise = tm.refreshCredentialsIfNeeded(slot.keyId);
      // Proof-of-in-flight: the upstream mock has actually entered before
      // detach runs — otherwise this race could pass even under a regression
      // where detach happens first.
      await startedPromise;
      await tm.detachOAuth(slot.keyId);
      const postDetachSnap = structuredClone(await store.load());
      releaseRefresh();
      await refreshPromise;
      const finalSnap = await store.load();
      // WHOLE-SNAPSHOT equality (Codex v2 tightening). `mutate` always bumps
      // revision on commit — even when the guarded callback is a no-op —
      // so we normalize revision before comparing the data shape.
      const normalize = <T extends { revision: number }>(s: T): T => ({ ...s, revision: 0 });
      expect(normalize(finalSnap)).toEqual(normalize(postDetachSnap));
      // Spot-check: no attachment resurrection.
      expect((finalSnap.registry.slots[0] as any).oauthAttachment).toBeUndefined();
    });

    /**
     * `attachOAuth` kicks off a FIRE-AND-FORGET profile sync
     * (token-manager.ts: `this.refreshOAuthProfile(keyId).catch(...)`), so the
     * fresh generation's own `oauthAttachment.profile` can land either side of
     * the snapshot these tests capture — green locally, red on a loaded CI
     * runner (observed: run 30681106933, `+ "profile": { … "fetchedAt": …}`
     * 5ms after `attachedAt`).
     *
     * That write is legitimate: it is the NEW generation writing its own data,
     * which is precisely what the guard is supposed to allow. So it is lifted
     * out of the byte-for-byte comparison and asserted separately — a profile
     * belonging to the STALE generation would still fail, which is the property
     * these tests exist to protect.
     */
    const stripProfile = <T>(value: T): T => {
      const clone = structuredClone(value) as any;
      const attachment = clone?.registry?.slots?.[0]?.oauthAttachment ?? clone?.oauthAttachment ?? clone;
      if (attachment && typeof attachment === 'object') delete attachment.profile;
      return clone as T;
    };

    const expectProfileBelongsToFreshGeneration = (attachment: any, freshAttachedAt: number | undefined): void => {
      if (!attachment?.profile) return;
      expect(typeof freshAttachedAt).toBe('number');
      expect(attachment.profile.fetchedAt).toBeGreaterThanOrEqual(freshAttachedAt as number);
    };

    // ── T5i / T5j: detach + re-attach before persist — attachment-generation
    // guard (Codex P0 fix #3, attachedAt fingerprint).
    //
    // These prove the deeper failure mode from the code review: if the
    // operator detaches AND re-attaches the same keyId while an old
    // refresh/usage fetch is still in flight, the stale persist must not
    // clobber the newer attachment generation.
    it('T5i: stale refresh does NOT overwrite a fresh re-attached generation (pure-generation guard)', async () => {
      // Codex v3 tightening — BOTH attach generations use a BYTE-IDENTICAL
      // credential payload (same accessToken, refreshToken, expiresAtMs,
      // scopes). The ONLY difference between them is the `attachedAt`
      // fingerprint stamped internally by attachOAuth. This closes two
      // loopholes from prior rounds:
      //   (a) v2 used different accessTokens, so a regression to a
      //       value-based guard on accessToken would still pass.
      //   (b) v3 still had asymmetric expiresAtMs (first attach expired,
      //       reattach default future), so a regression keyed on
      //       expiresAtMs would still pass.
      // The creds are expired, so the fresh generation's own attachOAuth legs
      // also refresh it (legitimately). Its usage fetch (a bucket of its own:
      // the usage dedupe is per attachment generation) and its profile sync
      // both resolve the token through the fresh generation's refresh dedupe,
      // so they share one refresh. That refresh is held until the stale
      // refresh's persist decision is made, so at that decision the slot
      // still carries the identical credentials and only `attachedAt` tells
      // the generations apart. A guard keyed on the access token fails here.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      // Single creds literal reused for BOTH attaches → identical payload
      // across generations; `attachedAt` is the only thing that differs.
      const identicalCreds = makeOAuthCreds({
        accessToken: 'oat-SHARED',
        expiresAtMs: Date.now() - 60_000,
      });
      const { promise: refreshGate, release: releaseRefresh } = holdGate<void>(undefined);
      const { promise: freshRefreshGate, release: releaseFreshRefresh } = holdGate<void>(undefined);
      let signalStarted!: () => void;
      const startedPromise = new Promise<void>((r) => {
        signalStarted = r;
      });
      // The first refresh is the stale generation's. It is gated, and every
      // stale caller (both attach legs and refreshCredentialsIfNeeded) joins
      // it through the refresh dedupe. Installed before the first attach so
      // no leg can refresh the stale generation ahead of the gate.
      type OAuthCredentials = import('../oauth/refresher').OAuthCredentials;
      refreshClaudeCredentialsMock.mockImplementationOnce(async (current: OAuthCredentials) => {
        signalStarted();
        await refreshGate;
        return {
          ...current,
          // Force a token-change: a regression keyed on accessToken diff
          // would say "no change, safe to write" and clobber the fresh gen.
          accessToken: `${current.accessToken}-refreshed`,
          expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
        };
      });
      // Any later refresh is the fresh generation refreshing itself. It waits
      // for its own gate and returns a distinct token.
      refreshClaudeCredentialsMock.mockImplementation(async (current: OAuthCredentials) => {
        await freshRefreshGate;
        return { ...current, accessToken: 'oat-FRESH-GEN', expiresAtMs: Date.now() + 10 * 60 * 60 * 1000 };
      });
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      const usageSpy = vi.spyOn(tm, 'fetchAndStoreUsage');
      // Record each entry into refreshAccessToken by the attachment generation
      // it was called for. A caller enters once its own store read is done;
      // the first per generation starts that generation's refresh and the rest
      // join it. Waiting on these entries pins which generation each leg read
      // before any gate opens.
      type RefreshEntry = (slot: { oauthAttachment: { attachedAt?: number } }) => Promise<string>;
      const internals = tm as unknown as { refreshAccessToken: RefreshEntry };
      const refreshAccessToken = internals.refreshAccessToken.bind(tm);
      const refreshEntries: Array<number | undefined> = [];
      const entryWaiters: Array<() => void> = [];
      vi.spyOn(internals, 'refreshAccessToken').mockImplementation((target) => {
        refreshEntries.push(target.oauthAttachment.attachedAt);
        for (const wake of entryWaiters.splice(0)) wake();
        return refreshAccessToken(target);
      });
      const untilRefreshEntries = async (match: (attachedAt: number | undefined) => boolean, count: number) => {
        while (refreshEntries.filter(match).length < count) {
          await new Promise<void>((r) => entryWaiters.push(r));
        }
      };
      await tm.attachOAuth(slot.keyId, identicalCreds, true);
      // Capture the stale generation BEFORE detach so we can later assert the
      // fresh generation differs from it only in `attachedAt`.
      const postAttachStaleSnap = await store.load();
      const staleAttachment = structuredClone((postAttachStaleSnap.registry.slots[0] as any).oauthAttachment);
      const staleAttachedAt: number | undefined = staleAttachment.attachedAt;
      expect(typeof staleAttachedAt).toBe('number');
      const staleRefreshPromise = tm.refreshCredentialsIfNeeded(slot.keyId);
      await startedPromise;
      // All three stale callers (both attach legs and refreshCredentialsIfNeeded)
      // have read the stale generation and joined its held refresh, so none of
      // them can read the fresh generation after the re-attach below.
      await untilRefreshEntries((attachedAt) => attachedAt === staleAttachedAt, 3);
      // Handle on the stale refresh itself, whichever caller started it. It
      // settles after its persist decision.
      const refreshInFlight = (tm as unknown as { refreshInFlight: Map<string, Promise<string>> }).refreshInFlight;
      const staleRefresh = refreshInFlight.get(`${slot.keyId}:${staleAttachedAt}`);
      expect(staleRefresh).toBeDefined();
      // Let the clock pass the stale fingerprint so the reattach mints a
      // strictly different `attachedAt` (Date.now() resolution is 1ms).
      while (Date.now() <= (staleAttachedAt as number)) {
        await new Promise((r) => setImmediate(r));
      }
      await tm.detachOAuth(slot.keyId);
      // Reattach with the IDENTICAL creds payload — only attachedAt differs.
      await tm.attachOAuth(slot.keyId, identicalCreds, true);
      // Both fresh legs (usage fetch, profile sync) reach the fresh refresh
      // while the stale refresh is still held: the first starts it, the second
      // joins it. A fresh usage leg that shared the stale generation's
      // in-flight usage fetch would wait on the stale gate and never get here.
      // A leg still reading the store when the fresh refresh persists could
      // otherwise start a second refresh off its pre-persist read.
      await untilRefreshEntries((attachedAt) => attachedAt !== staleAttachedAt, 2);
      // One stale refresh plus one fresh refresh that both fresh legs share.
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(2);
      const postReattachSnap = await store.load();
      const freshAttachment = structuredClone((postReattachSnap.registry.slots[0] as any).oauthAttachment);
      const freshAttachedAt: number | undefined = freshAttachment.attachedAt;
      // The two generations minted DIFFERENT fingerprints, and nothing else
      // differs. If the fingerprints ever become equal, the test would stop
      // exercising the guard at all.
      expect(typeof freshAttachedAt).toBe('number');
      expect(freshAttachedAt).not.toBe(staleAttachedAt);
      expect({ ...freshAttachment, attachedAt: 0 }).toEqual({ ...staleAttachment, attachedAt: 0 });
      // Decide the stale write now. The fresh generation's refresh is still
      // held, so the slot holds the identical credentials.
      releaseRefresh();
      await staleRefresh;
      const afterStaleSnap = await store.load();
      // Pure-generation guard: the stale write was dropped although only
      // `attachedAt` differed.
      expect((afterStaleSnap.registry.slots[0] as { oauthAttachment?: unknown }).oauthAttachment).toEqual(
        freshAttachment,
      );
      // Let the fresh generation refresh itself, then settle every remaining
      // leg of both generations.
      releaseFreshRefresh();
      await staleRefreshPromise;
      await Promise.all([...syncSpy.mock.results, ...usageSpy.mock.results].map((r) => r.value));
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(2);
      const finalSnap = await store.load();
      const finalAttachment = (finalSnap.registry.slots[0] as any).oauthAttachment;
      // Only the fresh generation's own refresh and profile sync landed.
      expect(finalAttachment.attachedAt).toBe(freshAttachedAt);
      expect(finalAttachment.accessToken).toBe('oat-FRESH-GEN');
      expect(finalAttachment.accessToken).not.toBe('oat-SHARED-refreshed');
      expect(finalAttachment.profile).toBeDefined();
      expectProfileBelongsToFreshGeneration(finalAttachment, freshAttachedAt);
    });

    it('T5j: stale usage fetch does NOT write state onto a freshly re-attached generation (pure-generation guard)', async () => {
      // Codex v3 tightening — credential payload is BYTE-IDENTICAL across
      // the stale and fresh attachments; the ONLY generational
      // distinguisher is `attachedAt`, and we explicitly assert the two
      // fingerprints are strictly unequal before exercising the race.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      // Pin the CI ordering instead of hoping for it: the fire-and-forget
      // profile sync is gated so it lands strictly BETWEEN `postReattachSnap`
      // and `finalSnap` — the exact window that made run 30681106933 red.
      const { promise: profileGate, release: releaseProfile } = holdGate<void>(undefined);
      fetchOAuthProfileMock.mockImplementation(async () => {
        await profileGate;
        return { fetchedAt: Date.now(), email: 'test@example.com', rateLimitTier: 'default_claude_max_20x' };
      });
      const identicalCreds = makeOAuthCreds({ accessToken: 'oat-SHARED' });
      await tm.attachOAuth(slot.keyId, identicalCreds, true);
      // Capture the stale generation's fingerprint BEFORE detach.
      const postAttachStaleSnap = await store.load();
      const staleAttachedAt: number | undefined = (postAttachStaleSnap.registry.slots[0] as any).oauthAttachment
        ?.attachedAt;
      const { promise: fetchGate, release: releaseFetch } = holdGate<void>(undefined);
      let signalStarted!: () => void;
      const startedPromise = new Promise<void>((r) => {
        signalStarted = r;
      });
      fetchUsageMock.mockImplementationOnce(async () => {
        signalStarted();
        await fetchGate;
        return {
          snapshot: {
            fetchedAt: '2026-04-19T00:00:00Z',
            sevenDay: { utilization: 99, resetsAt: '2026-04-19T05:00:00Z' },
          },
          nextFetchAllowedAtMs: Date.now() + 60_000,
        };
      });
      const staleUsagePromise = tm.fetchAndStoreUsage(slot.keyId);
      await startedPromise;
      // Force wall-clock gap so the fresh generation's `attachedAt` differs.
      await new Promise((r) => setTimeout(r, 5));
      await tm.detachOAuth(slot.keyId);
      // Reattach with the IDENTICAL creds payload — only attachedAt differs.
      await tm.attachOAuth(slot.keyId, identicalCreds, true);
      const postReattachSnap = structuredClone(await store.load());
      const freshAttachedAt: number | undefined = (postReattachSnap.registry.slots[0] as any).oauthAttachment
        ?.attachedAt;
      // Two generations → two strictly different fingerprints. If this
      // ever collapses to equality, the race below would pass trivially.
      expect(typeof staleAttachedAt).toBe('number');
      expect(typeof freshAttachedAt).toBe('number');
      expect(freshAttachedAt).not.toBe(staleAttachedAt);
      // Land the fresh generation's profile write now — after the snapshot
      // above, before the one below.
      releaseProfile();
      await vi.waitFor(async () => {
        const snap = await store.load();
        expect((snap.registry.slots[0] as any).oauthAttachment?.profile).toBeDefined();
      });
      releaseFetch();
      await staleUsagePromise;
      const finalSnap = await store.load();
      // WHOLE-SNAPSHOT equality (revision-normalized). Any stale write to
      // state or slot fails the assertion — not only the `usage` field.
      const normalize = <T extends { revision: number }>(s: T): T => stripProfile({ ...s, revision: 0 });
      expect(normalize(finalSnap)).toEqual(normalize(postReattachSnap));
      // Spot-checks.
      expectProfileBelongsToFreshGeneration((finalSnap.registry.slots[0] as any).oauthAttachment, freshAttachedAt);
      expect(finalSnap.state[slot.keyId]?.usage).toBeUndefined();
      expect((finalSnap.registry.slots[0] as any).oauthAttachment?.attachedAt).toBe(freshAttachedAt);
      expect((finalSnap.registry.slots[0] as any).oauthAttachment?.accessToken).toBe('oat-SHARED');
    });

    // ── T5k / T5l / T5m: usage dedupe is keyed by attachment generation ──
    //
    // The generation guard drops a stale generation's usage write. If the
    // fresh generation's attach-time usage leg shared the stale generation's
    // in-flight fetch, the fresh attachment would get no usage at all until
    // the next card open.
    const usageSnapshot = (utilization: number) => ({
      fetchedAt: '2026-04-19T00:00:00Z',
      sevenDay: { utilization, resetsAt: '2026-04-19T05:00:00Z' },
    });
    const STALE_USAGE = usageSnapshot(11);
    const FRESH_USAGE = usageSnapshot(22);
    const attachedAtOf = (snap: { registry: { slots: unknown[] } }): number | undefined =>
      (snap.registry.slots[0] as { oauthAttachment?: { attachedAt?: number } } | undefined)?.oauthAttachment
        ?.attachedAt;

    /**
     * Attach a stale generation, hold its attach-time usage fetch upstream,
     * then detach and re-attach. Returns both attach-time usage legs; the
     * stale one stays held until `releaseStale()`.
     */
    const reattachWhileStaleUsageHeld = async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const { promise: staleGate, release: releaseStaleGate } = holdGate<void>(undefined);
      const releaseStale = () => releaseStaleGate(undefined);
      let signalStaleStarted!: () => void;
      const staleStarted = new Promise<void>((r) => {
        signalStaleStarted = r;
      });
      // Keyed on the token: each generation's fetch is told apart by the
      // credentials it was issued with.
      fetchUsageMock.mockImplementation(async (token: string) => {
        if (token === 'oat-STALE') {
          signalStaleStarted();
          await staleGate;
          return { snapshot: STALE_USAGE, nextFetchAllowedAtMs: Date.now() + 60_000 };
        }
        return { snapshot: FRESH_USAGE, nextFetchAllowedAtMs: Date.now() + 60_000 };
      });
      const usageSpy = vi.spyOn(tm, 'fetchAndStoreUsage');
      await tm.attachOAuth(slot.keyId, makeOAuthCreds({ accessToken: 'oat-STALE' }), true);
      const staleAttachedAt = attachedAtOf(await store.load());
      expect(typeof staleAttachedAt).toBe('number');
      // The stale generation's attach-time usage fetch is now held upstream.
      await staleStarted;
      // Let the clock pass the stale fingerprint so the re-attach mints a
      // strictly different `attachedAt` (Date.now() resolution is 1ms).
      while (Date.now() <= (staleAttachedAt as number)) {
        await new Promise((r) => setImmediate(r));
      }
      await tm.detachOAuth(slot.keyId);
      await tm.attachOAuth(slot.keyId, makeOAuthCreds({ accessToken: 'oat-FRESH' }), true);
      const freshAttachedAt = attachedAtOf(await store.load());
      expect(typeof freshAttachedAt).toBe('number');
      expect(freshAttachedAt).not.toBe(staleAttachedAt);
      expect(usageSpy).toHaveBeenCalledTimes(2);
      const [staleLeg, freshLeg] = usageSpy.mock.results.map((r) => r.value as Promise<unknown>);
      return { store, slot, staleLeg, freshLeg, releaseStale, freshAttachedAt };
    };

    it('T5k: re-attach while the stale usage fetch is held — the fresh generation fetches and persists its own usage', async () => {
      const { store, slot, staleLeg, freshLeg, releaseStale, freshAttachedAt } = await reattachWhileStaleUsageHeld();
      releaseStale();
      const [, freshResult] = await Promise.all([staleLeg, freshLeg]);
      // The fresh attach-time leg made its own round-trip with the fresh token.
      expect(fetchUsageMock.mock.calls.map((c) => c[0])).toEqual(['oat-STALE', 'oat-FRESH']);
      // It returned the fresh generation's numbers, not the stale ones.
      expect(freshResult).toEqual(FRESH_USAGE);
      // The fresh usage persisted; the stale write was dropped by the guard.
      const finalSnap = await store.load();
      expect(finalSnap.state[slot.keyId]?.usage).toEqual(FRESH_USAGE);
      expect(attachedAtOf(finalSnap)).toBe(freshAttachedAt);
    });

    it('T5l: the fresh generation usage leg settles, persisted, while the stale fetch is still held', async () => {
      const { store, slot, staleLeg, freshLeg, releaseStale } = await reattachWhileStaleUsageHeld();
      // The stale fetch is NOT released yet. A fresh leg that shared it could
      // not settle here.
      const freshResult = await freshLeg;
      expect(fetchUsageMock.mock.calls.map((c) => c[0])).toEqual(['oat-STALE', 'oat-FRESH']);
      expect(freshResult).toEqual(FRESH_USAGE);
      expect((await store.load()).state[slot.keyId]?.usage).toEqual(FRESH_USAGE);
      // Releasing the stale fetch afterwards must not overwrite it.
      releaseStale();
      await staleLeg;
      expect((await store.load()).state[slot.keyId]?.usage).toEqual(FRESH_USAGE);
    });

    it('T5m: two concurrent fetches for the same generation still make one network call (control)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const usageSpy = vi.spyOn(tm, 'fetchAndStoreUsage');
      // The attach-time usage leg gets no upstream result, so it settles
      // without a write; settle it before the concurrent pair starts.
      fetchUsageMock.mockImplementation(async () => null);
      await tm.attachOAuth(slot.keyId, makeOAuthCreds({ accessToken: 'oat-ONE-GEN' }), true);
      await usageSpy.mock.results[0].value;
      fetchUsageMock.mockClear();
      const { promise: fetchGate, release: releaseFetch } = holdGate<void>(undefined);
      fetchUsageMock.mockImplementation(async () => {
        await fetchGate;
        return { snapshot: FRESH_USAGE, nextFetchAllowedAtMs: Date.now() + 60_000 };
      });
      const loadSpy = vi.spyOn(store, 'load');
      const loadsBefore = loadSpy.mock.results.length;
      const first = tm.fetchAndStoreUsage(slot.keyId);
      const second = tm.fetchAndStoreUsage(slot.keyId, { force: true });
      // Each call reads the store on entry to learn the slot's generation.
      // Once those reads settle, both calls have passed the in-flight lookup,
      // so releasing the upstream cannot let the second call miss the first.
      await Promise.all(loadSpy.mock.results.slice(loadsBefore).map((r) => r.value));
      releaseFetch(undefined);
      const results = await Promise.all([first, second]);
      expect(fetchUsageMock).toHaveBeenCalledTimes(1);
      expect(fetchUsageMock).toHaveBeenCalledWith('oat-ONE-GEN');
      expect(results).toEqual([FRESH_USAGE, FRESH_USAGE]);
      expect((await store.load()).state[slot.keyId]?.usage).toEqual(FRESH_USAGE);
    });
  });

  // ── T10/T10b: api_key runtime fence (Z3) ───────────────────

  describe('api_key runtime fence (Z3 — not runtime-selectable in phase 1)', () => {
    it('T10: applyToken throws for an api_key slot; activeKeyId unchanged', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const cctSlot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const apiSlot = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      await expect(tm.applyToken(apiSlot.keyId)).rejects.toThrow(/api_key is not runtime-selectable/);
      const snap = await store.load();
      // The cct slot remains active — the fence must not have flipped it.
      expect(snap.registry.activeKeyId).toBe(cctSlot.keyId);
    });

    it('T10b: acquireLease rejects when only api_key slots exist (no healthy cct slot)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'api1', kind: 'api_key', value: 'sk-ant-api03-aaaaaaaaa' });
      await tm.addSlot({ name: 'api2', kind: 'api_key', value: 'sk-ant-api03-bbbbbbbbb' });
      // No cct slot at all → acquireLease must refuse rather than lease on api_key.
      await expect(tm.acquireLease('svc:fence', 60_000)).rejects.toThrow(/no healthy slot/);
    });

    it('T10b-ii: acquireLease falls through an api_key active slot and leases the first healthy cct', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const cctSlot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const apiSlot = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-aaaaaaaaa' });
      // Force activeKeyId to point at the api_key slot (bypassing applyToken's
      // fence so we can verify acquireLease handles the pre-existing state).
      await store.mutate((snap) => {
        snap.registry.activeKeyId = apiSlot.keyId;
      });
      const lease = await tm.acquireLease('svc:fall-through', 60_000);
      const snap = await store.load();
      // acquireLease must have pivoted activeKeyId to a cct slot.
      expect(snap.registry.activeKeyId).toBe(cctSlot.keyId);
      expect(snap.state[cctSlot.keyId].activeLeases.map((l) => l.leaseId)).toContain(lease.leaseId);
      expect(snap.state[apiSlot.keyId].activeLeases.map((l) => l.leaseId)).not.toContain(lease.leaseId);
    });

    it('T10-rotate: rotateToNext skips api_key candidates', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const cctA = await tm.addSlot({ name: 'a', kind: 'setup_token', value: 'vA' });
      await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-xxxxxxxxxxx' });
      const cctB = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'vB' });
      // Currently active is cctA. rotateToNext should skip the api_key and
      // land on cctB.
      const result = await tm.rotateToNext();
      expect(result?.keyId).toBe(cctB.keyId);
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(cctB.keyId);
      void cctA;
    });

    it('T10-rotate-rl: rotateOnRateLimit skips api_key candidates', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const cctA = await tm.addSlot({ name: 'a', kind: 'setup_token', value: 'vA' });
      await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-yyyyyyyyyyy' });
      const cctB = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'vB' });
      const result = await tm.rotateOnRateLimit('hit', { source: 'response_header', cooldownMinutes: 60 });
      expect(result.rotated?.keyId).toBe(cctB.keyId);
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(cctB.keyId);
      void cctA;
    });

    it('T10-ensure: ensureActiveSlot re-picks a cct slot when the persisted active is an api_key', async () => {
      // Pre-populate the store with an api_key as activeKeyId, then init()
      // and expect ensureActiveSlot() to self-heal by pivoting to a cct.
      const storePath = path.join(tmp, 'cct-store.json');
      const { storeMod } = await importSut();
      const bootstrap = new storeMod.CctStore(storePath);
      const apiKeyId = '01HZZZAPIKEY000000000000001';
      const cctKeyId = '01HZZZCCTAAA00000000000000A';
      await bootstrap.mutate((snap) => {
        snap.registry.slots.push({
          kind: 'api_key',
          keyId: apiKeyId,
          name: 'api',
          value: 'sk-ant-api03-seededseed',
          createdAt: new Date().toISOString(),
        });
        snap.registry.slots.push({
          kind: 'cct',
          source: 'setup',
          keyId: cctKeyId,
          name: 'cct',
          setupToken: 'sk-ant-oat01-seed',
          createdAt: new Date().toISOString(),
        });
        snap.state[apiKeyId] = { authState: 'healthy', activeLeases: [] };
        snap.state[cctKeyId] = { authState: 'healthy', activeLeases: [] };
        // Deliberately point active at the api_key slot.
        snap.registry.activeKeyId = apiKeyId;
      });
      process.env.SOMA_CCT_DISABLE_ENV_SEED = 'true';
      const { mod } = await importSut();
      const store = new storeMod.CctStore(storePath);
      const tm = new mod.TokenManager(store);
      await tm.init();
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(cctKeyId);
    });
  });

  // ── M1-S4: fetchAndStoreUsage { force } + fetchUsageForAllAttached { force } ──

  describe('fetchAndStoreUsage { force } + fetchUsageForAllAttached { force } (M1-S4)', () => {
    // The no-opts default keeps the gate: see `honours nextUsageFetchAllowedAt` under fetchAndStoreUsage.
    it('force:true bypasses nextUsageFetchAllowedAt gate (local throttle only)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Pin the gate into the future.
      await store.mutate((snap) => {
        snap.state[s.keyId].nextUsageFetchAllowedAt = new Date(Date.now() + 60_000).toISOString();
      });
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 90, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      // With force, fetchUsage MUST be invoked despite the gate.
      const result = await tm.fetchAndStoreUsage(s.keyId, { force: true });
      expect(fetchUsageMock).toHaveBeenCalledTimes(1);
      // #701 — percent-form stored verbatim.
      expect(result?.sevenDay?.utilization).toBe(90);
    });

    it('fetchUsageForAllAttached does NOT accept or forward force to per-slot calls (dedupe-over-force)', async () => {
      // `fetchUsageForAllAttached`'s opts type no longer carries `force` —
      // even if a caller tries to pass it via `as any`, the per-slot fan-out
      // still calls `fetchAndStoreUsage(keyId, {})`, so the local
      // `nextUsageFetchAllowedAt` gate blocks the transport hit. Card-open
      // and admin refresh-all paths always respect the throttle.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s1 = await tm.addSlot({
        name: 'o1',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a1' }),
        acknowledgedConsumerTosRisk: true,
      });
      const s2 = await tm.addSlot({
        name: 'o2',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a2' }),
        acknowledgedConsumerTosRisk: true,
      });
      // Gate BOTH into the future. If force were forwarded, fetchUsageMock
      // would still be called twice; because it is NOT forwarded, the gate
      // holds and neither slot reaches the transport.
      await store.mutate((snap) => {
        snap.state[s1.keyId].nextUsageFetchAllowedAt = new Date(Date.now() + 60_000).toISOString();
        snap.state[s2.keyId].nextUsageFetchAllowedAt = new Date(Date.now() + 60_000).toISOString();
      });
      fetchUsageMock.mockResolvedValue({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 10, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 2 * 60 * 1000,
      });
      // Caller tries to force — opts type rejects it, so we smuggle through
      // `as any` to simulate a future regression where someone re-adds `force`.
      // Both per-slot calls must still hit the gate and return null.
      const results = await tm.fetchUsageForAllAttached({ timeoutMs: 5000, force: true } as any);
      expect(fetchUsageMock).not.toHaveBeenCalled();
      expect(results[s1.keyId]).toBeNull();
      expect(results[s2.keyId]).toBeNull();
    });

    it('force:true + server 429 still bumps consecutiveUsageFailures and backoff (server-side 429 not bypassed)', async () => {
      const { mod, storeMod } = await importSut();
      const { UsageFetchError } = await import('../oauth/usage');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'oauth',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      fetchUsageMock.mockRejectedValueOnce(new UsageFetchError(429, '', 'too many'));
      const beforeMs = Date.now();
      const result = await tm.fetchAndStoreUsage(s.keyId, { force: true });
      expect(result).toBeNull();
      const snap = await store.load();
      expect(snap.state[s.keyId].consecutiveUsageFailures).toBe(1);
      const nextAllowed = snap.state[s.keyId].nextUsageFetchAllowedAt;
      expect(nextAllowed).toBeDefined();
      const allowedMs = new Date(nextAllowed!).getTime();
      expect(allowedMs).toBeGreaterThan(beforeMs);
    });

    it('generation guard: mid-flight detach + re-attach drops the write even under force', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct1', kind: 'setup_token', value: 'sk-ant-oat01-aaa' });
      const sharedCreds = makeOAuthCreds({ accessToken: 'oat-FORCED' });
      await tm.attachOAuth(slot.keyId, sharedCreds, true);
      const { promise: fetchGate, release: releaseFetch } = holdGate<void>(undefined);
      let signalStarted!: () => void;
      const startedPromise = new Promise<void>((r) => {
        signalStarted = r;
      });
      fetchUsageMock.mockImplementationOnce(async () => {
        signalStarted();
        await fetchGate;
        return {
          snapshot: {
            fetchedAt: '2026-04-19T00:00:00Z',
            sevenDay: { utilization: 42, resetsAt: '2026-04-19T05:00:00Z' },
          },
          nextFetchAllowedAtMs: Date.now() + 60_000,
        };
      });
      const usagePromise = tm.fetchAndStoreUsage(slot.keyId, { force: true });
      await startedPromise;
      await new Promise((r) => setTimeout(r, 5));
      await tm.detachOAuth(slot.keyId);
      await tm.attachOAuth(slot.keyId, sharedCreds, true);
      releaseFetch();
      await usagePromise;
      const final = await store.load();
      // Generation guard must reject the stale write even though force was set.
      expect(final.state[slot.keyId]?.usage).toBeUndefined();
    });

    // #644 review #9 — attachedAt fingerprint guard regression.
    // The reviewer flagged that the attachedAt write-time check lacks a
    // dedicated, named regression test. The generation-guard test above uses
    // force-through-the-public-API and the dedupe map as side effects. This
    // test isolates the invariant: the write-time comparison
    // `slotNow.oauthAttachment.attachedAt !== preAttachedAt` MUST drop the
    // stale usage payload even when the keyId and the credentials are
    // otherwise unchanged — what matters is only the attachedAt stamp.
    it('attachedAt fingerprint guard drops stale usage write across detach+re-attach (#644 review #9)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'cct-fp', kind: 'setup_token', value: 'sk-ant-oat01-bbb' });
      const creds = makeOAuthCreds({ accessToken: 'oat-FP' });
      await tm.attachOAuth(slot.keyId, creds, true);
      const before = await store.load();
      const slotV1 = before.registry.slots.find((s) => s.keyId === slot.keyId) as any;
      const attachedAtV1: number | undefined = slotV1?.oauthAttachment?.attachedAt;
      expect(attachedAtV1).toBeGreaterThan(0);

      // Suspend the fetch so we can flip attachedAt between dispatch and commit.
      const { promise: fetchGate, release: releaseFetch } = holdGate<void>(undefined);
      let signalStarted!: () => void;
      const started = new Promise<void>((r) => {
        signalStarted = r;
      });
      fetchUsageMock.mockImplementationOnce(async () => {
        signalStarted();
        await fetchGate;
        return {
          snapshot: {
            fetchedAt: '2026-04-20T00:00:00Z',
            sevenDay: { utilization: 77, resetsAt: '2026-04-20T05:00:00Z' },
          },
          nextFetchAllowedAtMs: Date.now() + 60_000,
        };
      });

      const fetchPromise = tm.fetchAndStoreUsage(slot.keyId, { force: true });
      await started;
      // Give the fetch pre-capture a microtask window to snapshot attachedAt.
      await new Promise((r) => setTimeout(r, 5));

      // Detach + re-attach deliberately to bump the attachedAt stamp. Same
      // credentials on purpose — the guard is keyed on attachedAt, not creds.
      await tm.detachOAuth(slot.keyId);
      await tm.attachOAuth(slot.keyId, creds, true);
      const after = await store.load();
      const slotV2 = after.registry.slots.find((s) => s.keyId === slot.keyId) as any;
      const attachedAtV2: number | undefined = slotV2?.oauthAttachment?.attachedAt;
      expect(attachedAtV2).toBeDefined();
      expect(attachedAtV2).not.toBe(attachedAtV1);

      releaseFetch();
      await fetchPromise;

      // The write MUST have been dropped: the pre-captured attachedAt (v1) no
      // longer matches the current attachedAt (v2). No usage must be stored.
      const final = await store.load();
      expect(final.state[slot.keyId]?.usage).toBeUndefined();
    });
  });

  // ── #668 follow-up — disableRotation filter (isEligible) ─
  describe('disableRotation filter (card v2)', () => {
    async function setDisable(store: any, keyId: string, flag: boolean) {
      await store.mutate((snap: any) => {
        const target = snap.registry.slots.find((s: any) => s.keyId === keyId);
        if (!target) throw new Error('not found');
        if (flag) target.disableRotation = true;
        else delete target.disableRotation;
      });
    }

    it('acquireLease skips a slot flagged with disableRotation=true', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const parked = await tm.addSlot({ name: 'parked', kind: 'setup_token', value: 'sk-ant-oat01-p' });
      const live = await tm.addSlot({ name: 'live', kind: 'setup_token', value: 'sk-ant-oat01-l' });
      await setDisable(store, parked.keyId, true);
      // Force active to the parked slot, then acquire — must rotate to `live`.
      await store.mutate((snap: any) => {
        snap.registry.activeKeyId = parked.keyId;
      });
      const lease = await tm.acquireLease('test');
      const snap = await tm.getSnapshot();
      expect(snap.registry.activeKeyId).toBe(live.keyId);
      expect(lease.leaseId).toBeDefined();
    });

    it('rotateToNext skips a disableRotation=true slot in the cycle', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const a = await tm.addSlot({ name: 'a', kind: 'setup_token', value: 'sk-ant-oat01-a' });
      const parked = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'sk-ant-oat01-b' });
      const c = await tm.addSlot({ name: 'c', kind: 'setup_token', value: 'sk-ant-oat01-c' });
      await setDisable(store, parked.keyId, true);
      await tm.applyToken(a.keyId);
      const rotated = await tm.rotateToNext();
      expect(rotated?.keyId).toBe(c.keyId);
    });

    it('rotateOnRateLimit skips a disableRotation=true candidate', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const a = await tm.addSlot({ name: 'a', kind: 'setup_token', value: 'sk-ant-oat01-a' });
      const parked = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'sk-ant-oat01-b' });
      const c = await tm.addSlot({ name: 'c', kind: 'setup_token', value: 'sk-ant-oat01-c' });
      await setDisable(store, parked.keyId, true);
      await tm.applyToken(a.keyId);
      const rotated = await tm.rotateOnRateLimit('test', { source: 'manual' });
      expect(rotated.rotated?.keyId).toBe(c.keyId);
    });

    it('disableRotation=false (or absent) does not affect eligibility', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const a = await tm.addSlot({ name: 'a', kind: 'setup_token', value: 'sk-ant-oat01-a' });
      const b = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'sk-ant-oat01-b' });
      await tm.applyToken(a.keyId);
      const rotated = await tm.rotateToNext();
      expect(rotated?.keyId).toBe(b.keyId);
    });
  });

  // ── #653 M2 — forceRefreshOAuth + refreshAllAttachedOAuthTokens ──

  describe('forceRefreshOAuth (#653 M2)', () => {
    it('force-refreshes a single attached slot regardless of TTL (no 7h-buffer short-circuit)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'o',
        kind: 'oauth_credentials',
        // fresh token, expires 10h out — well outside the 7h refresh buffer
        credentials: makeOAuthCreds({
          accessToken: 'old-access',
          refreshToken: 'ref-1',
          expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
        }),
        acknowledgedConsumerTosRisk: true,
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockResolvedValue({
        accessToken: 'new-access',
        refreshToken: 'ref-2',
        expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
        scopes: [...VALID_OAUTH_SCOPES],
      });
      // The legacy `refreshCredentialsIfNeeded` would SKIP this call because
      // expiresAtMs is 10h out (> 7h REFRESH_BUFFER_MS). The new public
      // method must bypass that short-circuit.
      await tm.refreshCredentialsIfNeeded(slot.keyId);
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
      // forceRefreshOAuth fires the HTTP call.
      await tm.forceRefreshOAuth(slot.keyId);
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(1);
      // Persisted — the active access token is the new one.
      const accessToken = await activeAccessToken(tm);
      expect(accessToken).toBe('new-access');
    });

    it('no-op when slot has no oauthAttachment (bare setup-token / api_key / unknown keyId)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const api = await tm.addSlot({ name: 'a', kind: 'api_key', value: 'sk-ant-api03-abcdefgh' });
      const bare = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'sk-ant-oat01-xyz' });
      refreshClaudeCredentialsMock.mockReset();
      await tm.forceRefreshOAuth(api.keyId);
      await tm.forceRefreshOAuth(bare.keyId);
      await tm.forceRefreshOAuth('unknown-keyid');
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
    });

    it('propagates OAuthRefreshError (401→refresh_failed / 403→revoked) for caller awareness', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'o',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      const { OAuthRefreshError } = await import('../oauth/refresher');
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockRejectedValue(
        new OAuthRefreshError(401, '{"error":"invalid_grant"}', 'invalid_grant'),
      );
      await expect(tm.forceRefreshOAuth(slot.keyId)).rejects.toThrow(/invalid_grant/);
      // Side-effect — authState transitions to refresh_failed on 401.
      const snap = await tm.getSnapshot();
      expect(snap.state[slot.keyId]?.authState).toBe('refresh_failed');
    });

    it('preserves oauthAttachment.profile across a successful refresh (v2 card)', async () => {
      // addSlot and the refresh both sync the profile in the background. Fail
      // that fetch, or its write lands on top of the profile seeded below.
      fetchOAuthProfileMock.mockRejectedValue(new Error('no profile sync in this test'));
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'o',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Seed a profile directly on the persisted attachment (mimics what
      // `refreshOAuthProfile` writes after the first fetch).
      const fetchedAt = 1_700_000_000_000;
      await store.mutate((snap) => {
        const target = snap.registry.slots.find((s: any) => s.keyId === slot.keyId);
        if (!target || target.kind !== 'cct' || !target.oauthAttachment) throw new Error('seed failed');
        target.oauthAttachment.profile = {
          email: 'alice@example.com',
          accountUuid: 'acc-1',
          rateLimitTier: 'default_claude_max_20x',
          fetchedAt,
        };
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockResolvedValue({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
        scopes: [...VALID_OAUTH_SCOPES],
      });
      await tm.forceRefreshOAuth(slot.keyId);
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s: any) => s.keyId === slot.keyId) as any;
      expect(after.oauthAttachment.accessToken).toBe('new-access');
      expect(after.oauthAttachment.profile).toEqual({
        email: 'alice@example.com',
        accountUuid: 'acc-1',
        rateLimitTier: 'default_claude_max_20x',
        fetchedAt,
      });
    });
  });

  // ── #668 follow-up — refreshOAuthProfile ─────────────────
  describe('refreshOAuthProfile (card v2)', () => {
    it('persists the fetched profile onto the slot attachment', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'p1',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockResolvedValue({
        fetchedAt: 1_800_000_000_000,
        email: 'alice@example.com',
        accountUuid: 'uuid-1',
        rateLimitTier: 'default_claude_max_20x',
      });
      const result = await tm.refreshOAuthProfile(slot.keyId);
      expect(result?.email).toBe('alice@example.com');
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s: any) => s.keyId === slot.keyId) as any;
      expect(after.oauthAttachment.profile).toEqual({
        fetchedAt: 1_800_000_000_000,
        email: 'alice@example.com',
        accountUuid: 'uuid-1',
        rateLimitTier: 'default_claude_max_20x',
      });
    });

    it('dedupes concurrent calls for the same slot — single network fetch', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'p2',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      fetchOAuthProfileMock.mockReset();
      const { promise: gate, release: resolve } = holdGate<unknown>({ fetchedAt: 0 });
      fetchOAuthProfileMock.mockImplementation(async () => gate);
      const p1 = tm.refreshOAuthProfile(slot.keyId);
      const p2 = tm.refreshOAuthProfile(slot.keyId);
      resolve({ fetchedAt: Date.now(), email: 'x@y.com' });
      await Promise.all([p1, p2]);
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(1);
    });

    it('attachedAt guard: detach + reattach mid-flight drops the stale write', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'setup-p',
        kind: 'setup_token',
        value: 'sk-ant-oat01-zzz',
      });
      // First generation: attach (also triggers a fire-and-forget profile
      // sync that we let complete under the default mock so it doesn't mix
      // with the explicit in-flight call below).
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockResolvedValue({ fetchedAt: 1, email: 'bootstrap@example.com' });
      await tm.attachOAuth(
        slot.keyId,
        {
          accessToken: 'a1',
          refreshToken: 'r1',
          expiresAtMs: Date.now() + 10 * 3_600_000,
          scopes: [...VALID_OAUTH_SCOPES],
        },
        true,
      );
      await new Promise((r) => setTimeout(r, 10));
      // Clear profile the attach-triggered fetch wrote so we can observe the
      // guard rejecting the stale generation's write cleanly.
      await store.mutate((snap: any) => {
        const target = snap.registry.slots.find((s: any) => s.keyId === slot.keyId);
        if (target?.oauthAttachment) delete target.oauthAttachment.profile;
      });
      // Now set up the gated mock for the explicit in-flight call.
      fetchOAuthProfileMock.mockReset();
      const { promise: gate, release: resolveGated } = holdGate<unknown>({ fetchedAt: 0 });
      fetchOAuthProfileMock.mockImplementation(async () => gate);
      const inFlight = tm.refreshOAuthProfile(slot.keyId);
      // Detach, then re-attach under a new generation. We swap the mock to a
      // no-network resolver for the attach-triggered sync so it doesn't
      // deadlock on the gate.
      await tm.detachOAuth(slot.keyId);
      fetchOAuthProfileMock.mockImplementation(async () => ({
        fetchedAt: 99,
        email: 'new@gen.com',
      }));
      await tm.attachOAuth(
        slot.keyId,
        {
          accessToken: 'a2',
          refreshToken: 'r2',
          expiresAtMs: Date.now() + 10 * 3_600_000,
          scopes: [...VALID_OAUTH_SCOPES],
        },
        true,
      );
      await new Promise((r) => setTimeout(r, 10));
      // Now release the stale generation's fetch. Its write must be rejected
      // because the current attachedAt belongs to the new generation.
      resolveGated({ fetchedAt: 42, email: 'stale@gen.com' });
      await inFlight;
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s: any) => s.keyId === slot.keyId) as any;
      // The new generation's profile persisted; the stale write was dropped.
      expect(after.oauthAttachment.profile?.email).toBe('new@gen.com');
    });

    it('401 triggers one token refresh + one retry; success persists the fresh profile', async () => {
      const { mod, storeMod } = await importSut();
      const { OAuthProfileUnauthorizedError } = await import('../oauth/profile');
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'p3',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'pre-refresh', refreshToken: 'r-1' }),
        acknowledgedConsumerTosRisk: true,
      });
      fetchOAuthProfileMock.mockReset();
      let firstCall = true;
      fetchOAuthProfileMock.mockImplementation(async () => {
        if (firstCall) {
          firstCall = false;
          throw new OAuthProfileUnauthorizedError();
        }
        return { fetchedAt: 7, email: 'retry@example.com' };
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockResolvedValue({
        accessToken: 'post-refresh',
        refreshToken: 'r-2',
        expiresAtMs: Date.now() + 8 * 3_600_000,
        scopes: [...VALID_OAUTH_SCOPES],
      });
      const result = await tm.refreshOAuthProfile(slot.keyId);
      expect(result?.email).toBe('retry@example.com');
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(2);
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(1);
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s: any) => s.keyId === slot.keyId) as any;
      expect(after.oauthAttachment.profile?.email).toBe('retry@example.com');
    });

    it('non-401 error returns null and leaves existing profile untouched', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({
        name: 'p4',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Drain the fire-and-forget profile sync triggered by addSlot.
      await new Promise((r) => setTimeout(r, 10));
      // Seed a known profile so we can assert it stays put after the failure.
      await store.mutate((snap: any) => {
        const target = snap.registry.slots.find((s: any) => s.keyId === slot.keyId);
        target.oauthAttachment.profile = { fetchedAt: 100, email: 'prior@example.com' };
      });
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockRejectedValue(new Error('status=500 body=boom'));
      const result = await tm.refreshOAuthProfile(slot.keyId);
      expect(result).toBeNull();
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s: any) => s.keyId === slot.keyId) as any;
      expect(after.oauthAttachment.profile?.email).toBe('prior@example.com');
    });

    it('addSlot(oauth_credentials) fires a one-shot profile sync (fire-and-forget)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      // Hold the fetch so the sync is provably still running when addSlot
      // returns. A poll on the fetch count plus a short sleep raced the
      // profile write (the fetch is counted before #writeProfile lands).
      type OAuthProfile = import('../oauth/profile').OAuthProfile;
      const { promise: fetched, release: releaseFetch } = holdGate<OAuthProfile>({ fetchedAt: 0 });
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockImplementation(async () => fetched);
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      const slot = await tm.addSlot({
        name: 'legacy-att',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      const profileOf = async () =>
        (
          (await tm.getSnapshot()).registry.slots.find((s) => s.keyId === slot.keyId) as {
            oauthAttachment?: { profile?: OAuthProfile };
          }
        )?.oauthAttachment?.profile;
      // addSlot started the sync and returned without awaiting it.
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalledWith(slot.keyId);
      expect(await profileOf()).toBeUndefined();
      releaseFetch({ fetchedAt: 1, email: 'created@example.com' });
      await syncSpy.mock.results[0].value;
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(1);
      expect((await profileOf())?.email).toBe('created@example.com');
    });

    it('attachOAuth on a setup-source slot fires a one-shot profile sync', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 's', kind: 'setup_token', value: 'sk-ant-oat01-zz' });
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockResolvedValue({ fetchedAt: 2, email: 'attach@example.com' });
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      const usageSpy = vi.spyOn(tm, 'fetchAndStoreUsage');
      await tm.attachOAuth(
        slot.keyId,
        {
          accessToken: 'a',
          refreshToken: 'r',
          expiresAtMs: Date.now() + 10 * 3_600_000,
          scopes: [...VALID_OAUTH_SCOPES],
        },
        true,
      );
      // attachOAuth started one profile sync and one usage fetch without
      // awaiting them. Settle both through their own promises.
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(usageSpy).toHaveBeenCalledTimes(1);
      await Promise.all([syncSpy.mock.results[0].value, usageSpy.mock.results[0].value]);
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(1);
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s) => s.keyId === slot.keyId) as {
        oauthAttachment?: { profile?: { email?: string } };
      };
      expect(after.oauthAttachment?.profile?.email).toBe('attach@example.com');
    });

    it('forceRefreshOAuth chains the profile sync by default; syncProfile=false isolates the token leg', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      const slot = await tm.addSlot({
        name: 'f1',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Settle the addSlot sync first. While it is still registered in
      // profileInflight, the chained sync below joins it instead of fetching
      // (the poll-then-reset version could see 0 fetches that way).
      expect(syncSpy).toHaveBeenCalledTimes(1);
      await syncSpy.mock.results[0].value;
      syncSpy.mockClear();
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockResolvedValue({ fetchedAt: 3, email: 'chained@example.com' });
      await tm.forceRefreshOAuth(slot.keyId);
      // forceRefreshOAuth starts the profile sync before it resolves, without
      // awaiting it.
      expect(syncSpy).toHaveBeenCalledTimes(1);
      await syncSpy.mock.results[0].value;
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(1);
      const snap = await tm.getSnapshot();
      const after = snap.registry.slots.find((s) => s.keyId === slot.keyId) as {
        oauthAttachment?: { profile?: { email?: string } };
      };
      expect(after.oauthAttachment?.profile?.email).toBe('chained@example.com');

      syncSpy.mockClear();
      fetchOAuthProfileMock.mockReset();
      await tm.forceRefreshOAuth(slot.keyId, { syncProfile: false });
      // A chained sync would have started before forceRefreshOAuth resolved,
      // so checking right after the await is enough.
      expect(syncSpy).not.toHaveBeenCalled();
      expect(fetchOAuthProfileMock).not.toHaveBeenCalled();
    });

    it('returns null for slots without an OAuth attachment (bare setup / api_key / unknown)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const api = await tm.addSlot({ name: 'a', kind: 'api_key', value: 'sk-ant-api03-abcdefgh' });
      const bare = await tm.addSlot({ name: 'b', kind: 'setup_token', value: 'sk-ant-oat01-xyz' });
      fetchOAuthProfileMock.mockReset();
      expect(await tm.refreshOAuthProfile(api.keyId)).toBeNull();
      expect(await tm.refreshOAuthProfile(bare.keyId)).toBeNull();
      expect(await tm.refreshOAuthProfile('unknown')).toBeNull();
      expect(fetchOAuthProfileMock).not.toHaveBeenCalled();
    });
  });

  describe('refreshAllAttachedOAuthTokens (#653 M2)', () => {
    it('fans out force-refresh to every attached slot, skipping api_key + bare setup', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefgh' });
      await tm.addSlot({ name: 'bare', kind: 'setup_token', value: 'sk-ant-oat01-bare' });
      const a = await tm.addSlot({
        name: 'oa',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a1', refreshToken: 'r1' }),
        acknowledgedConsumerTosRisk: true,
      });
      const b = await tm.addSlot({
        name: 'ob',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a2', refreshToken: 'r2' }),
        acknowledgedConsumerTosRisk: true,
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockImplementation(async (current: any) => ({
        accessToken: current.accessToken + '-refreshed',
        refreshToken: current.refreshToken,
        expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
        scopes: [...VALID_OAUTH_SCOPES],
      }));
      const results = await tm.refreshAllAttachedOAuthTokens({ timeoutMs: 5_000 });
      expect(Object.keys(results).sort()).toEqual([a.keyId, b.keyId].sort());
      expect(results[a.keyId]).toBe('ok');
      expect(results[b.keyId]).toBe('ok');
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(2);
    });

    it('per-slot error surfaces as "error" in the result map without poisoning the tick', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const ok = await tm.addSlot({
        name: 'ok',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ refreshToken: 'good' }),
        acknowledgedConsumerTosRisk: true,
      });
      const bad = await tm.addSlot({
        name: 'bad',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ refreshToken: 'stale' }),
        acknowledgedConsumerTosRisk: true,
      });
      const { OAuthRefreshError } = await import('../oauth/refresher');
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockImplementation(async (current: any) => {
        if (current.refreshToken === 'stale')
          throw new OAuthRefreshError(401, '{"error":"invalid_grant"}', 'invalid_grant');
        return {
          accessToken: 'new-good',
          refreshToken: 'good',
          expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
          scopes: [...VALID_OAUTH_SCOPES],
        };
      });
      const results = await tm.refreshAllAttachedOAuthTokens({ timeoutMs: 5_000 });
      expect(results[ok.keyId]).toBe('ok');
      expect(results[bad.keyId]).toBe('error');
      // The healthy slot completed despite the bad one throwing.
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(2);
      // Bad slot's authState transitioned to refresh_failed.
      const snap = await tm.getSnapshot();
      expect(snap.state[bad.keyId]?.authState).toBe('refresh_failed');
    });

    it('returns partial results within timeoutMs when upstream hangs', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await tm.addSlot({
        name: 'hang',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockImplementation(async () => new Promise(() => {}));
      const t0 = Date.now();
      const results = await tm.refreshAllAttachedOAuthTokens({ timeoutMs: 60 });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(500);
      // No keys land because the deadline fires first.
      expect(Object.keys(results).length).toBe(0);
    });

    it('awaitProfile: true returns within total deadline when profile fetch hangs', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      await tm.addSlot({
        name: 'ok',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds(),
        acknowledgedConsumerTosRisk: true,
      });
      // Settle the addSlot sync so nothing else contends for the store lock
      // once setTimeout is faked below (lock retries and CAS backoff use it).
      await syncSpy.mock.results[0].value;
      // Token refresh resolves fast; profile fetch hangs forever. Under
      // awaitProfile: true the second leg must also be bounded by the
      // shared deadline — otherwise the call never returns.
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockImplementation(async (current: any) => ({
        ...current,
        accessToken: `${current.accessToken}-refreshed`,
        expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
      }));
      // The hung fetch is released after the assertions so afterEach can
      // settle the profile sync.
      type OAuthProfile = import('../oauth/profile').OAuthProfile;
      const { promise: profileHeld, release: releaseProfile } = holdGate<OAuthProfile>({ fetchedAt: 0 });
      let signalFetching: () => void = () => {};
      const fetching = new Promise<void>((r) => {
        signalFetching = r;
      });
      fetchOAuthProfileMock.mockReset();
      fetchOAuthProfileMock.mockImplementation(async () => {
        signalFetching();
        return profileHeld;
      });
      // The shared deadline runs on fake setTimeout. A real 200ms budget let a
      // loaded runner's store I/O in the token leg miss the deadline (results
      // came back empty), so wall-clock time is taken out of the test.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let returned = false;
        const call = tm.refreshAllAttachedOAuthTokens({ timeoutMs: 60_000, awaitProfile: true });
        void call.then(() => {
          returned = true;
        });
        // The token leg finished and the profile leg is hung on its fetch.
        await fetching;
        await new Promise((r) => setImmediate(r));
        expect(returned).toBe(false);
        // Firing the shared deadline ends the call while the fetch still hangs.
        vi.advanceTimersByTime(60_000);
        const results = await call;
        // Token result landed even though the profile leg hung.
        expect(Object.values(results)).toEqual(['ok']);
      } finally {
        vi.useRealTimers();
      }
      releaseProfile({ fetchedAt: Date.now(), email: 'late@example.com' });
    });

    it('awaitProfile: true suppresses the fire-and-forget profile leg (one profile fetch per slot, not two)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      // Every profile sync enters through refreshOAuthProfile, so the spy's
      // recorded return values are handles on the addSlot fire-and-forget
      // syncs. Each handle settles only after its profileInflight entry is
      // cleared.
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      await tm.addSlot({
        name: 'one',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a1', refreshToken: 'r1' }),
        acknowledgedConsumerTosRisk: true,
      });
      await tm.addSlot({
        name: 'two',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a2', refreshToken: 'r2' }),
        acknowledgedConsumerTosRisk: true,
      });
      refreshClaudeCredentialsMock.mockReset();
      refreshClaudeCredentialsMock.mockImplementation(async (current: any) => ({
        ...current,
        accessToken: `${current.accessToken}-refreshed`,
        expiresAtMs: Date.now() + 8 * 60 * 60 * 1000,
      }));
      // Drain the two addSlot syncs through their own promises. Waiting for
      // the fetch count (#737, #810) was not enough: a fetch is counted while
      // its sync is still registered in profileInflight (#writeProfile waits
      // on the store lock), and the awaited leg below then joins that sync
      // instead of fetching — 1 call instead of 2 (see the next test).
      expect(syncSpy).toHaveBeenCalledTimes(2);
      await Promise.all(syncSpy.mock.results.map((r) => r.value));
      syncSpy.mockClear();
      fetchOAuthProfileMock.mockClear();
      await tm.refreshAllAttachedOAuthTokens({ timeoutMs: 5_000, awaitProfile: true });
      // One sync per slot: only the awaited leg enters refreshOAuthProfile,
      // because forceRefreshOAuth's fire-and-forget leg is suppressed by
      // syncProfile:false. The fetch count alone is a timing-dependent signal
      // for this: an unsuppressed fire-and-forget sync that is still in
      // flight is coalesced with the awaited one and adds no fetch.
      expect(syncSpy).toHaveBeenCalledTimes(2);
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(2);
    });

    it('awaitProfile: true joins a profile sync still in flight (no duplicate fetch, settles before return)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      // Hold slot one's addSlot profile fetch so its profileInflight entry is
      // provably still registered when the fan-out runs. Every other fetch
      // resolves immediately.
      type OAuthProfile = import('../oauth/profile').OAuthProfile;
      const { promise: held, release: releaseHeld } = holdGate<OAuthProfile>({ fetchedAt: 0 });
      let heldStarted: () => void = () => {};
      const heldStartedGate = new Promise<void>((r) => {
        heldStarted = r;
      });
      fetchOAuthProfileMock.mockImplementation(async (token: string) => {
        if (token === 'a1') {
          heldStarted();
          return held;
        }
        return { fetchedAt: Date.now(), email: `${token}@example.com` };
      });
      const syncSpy = vi.spyOn(tm, 'refreshOAuthProfile');
      const one = await tm.addSlot({
        name: 'one',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a1', refreshToken: 'r1' }),
        acknowledgedConsumerTosRisk: true,
      });
      const two = await tm.addSlot({
        name: 'two',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: 'a2', refreshToken: 'r2' }),
        acknowledgedConsumerTosRisk: true,
      });
      await heldStartedGate;
      // Settle slot two's addSlot sync completely; slot one's stays in flight.
      // This is the state a loaded runner leaves behind when the addSlot
      // fetch has been counted but its #writeProfile is still waiting on the
      // store lock.
      const twoSync = syncSpy.mock.calls.findIndex(([keyId]) => keyId === two.keyId);
      expect(twoSync).toBeGreaterThanOrEqual(0);
      await syncSpy.mock.results[twoSync].value;
      fetchOAuthProfileMock.mockClear();
      // Signal the coalescing decision itself: the moment refreshOAuthProfile
      // finds slot one's existing in-flight promise. The held fetch stays held.
      let signalJoined: () => void = () => {};
      const joined = new Promise<void>((r) => {
        signalJoined = r;
      });
      const inflight = (tm as unknown as { profileInflight: Map<string, Promise<unknown>> }).profileInflight;
      const realGet = inflight.get.bind(inflight);
      vi.spyOn(inflight, 'get').mockImplementation((key: string) => {
        const hit = realGet(key);
        if (hit !== undefined && key.startsWith(`${one.keyId}:`)) signalJoined();
        return hit;
      });
      let returned = false;
      const call = tm.refreshAllAttachedOAuthTokens({ timeoutMs: 5_000, awaitProfile: true });
      void call.then(() => {
        returned = true;
      });
      await joined;
      // Let everything except the joined sync finish: slot two's awaited leg,
      // then a macrotask turn so any continuation of refreshAll queued behind
      // it has run. refreshAll must still be waiting on slot one's joined
      // sync. If the joined promise were not awaited, it would have returned.
      const keyIds = syncSpy.mock.calls.map(([keyId]) => keyId);
      const twoAwaited = keyIds.lastIndexOf(two.keyId);
      expect(twoAwaited).toBeGreaterThan(twoSync);
      await syncSpy.mock.results[twoAwaited].value;
      await new Promise((r) => setImmediate(r));
      expect(returned).toBe(false);
      releaseHeld({ fetchedAt: Date.now(), email: 'held-one@example.com' });
      const results = await call;
      expect(results).toEqual({ [one.keyId]: 'ok', [two.keyId]: 'ok' });
      // Slot one's awaited leg joined the held sync, so only slot two fetched,
      // with its refreshed token.
      expect(fetchOAuthProfileMock).toHaveBeenCalledTimes(1);
      expect(fetchOAuthProfileMock).toHaveBeenCalledWith('a2-refreshed', expect.anything());
      // The joined sync is still awaited: its profile is persisted before
      // refreshAllAttachedOAuthTokens returns.
      const snap = await tm.getSnapshot();
      const profileOf = (keyId: string) =>
        (snap.registry.slots.find((s) => s.keyId === keyId) as { oauthAttachment?: { profile?: OAuthProfile } })
          ?.oauthAttachment?.profile;
      expect(profileOf(one.keyId)?.email).toBe('held-one@example.com');
      expect(profileOf(two.keyId)?.email).toBe('a2-refreshed@example.com');
    });
  });

  // ── Issue #673 — getValidAccessToken purpose split ─────────

  describe('getValidAccessToken purpose split (issue #673)', () => {
    it("'dispatch': cct/setup WITH oauthAttachment returns setupToken (NOT attachment access)", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const SETUP_TOKEN = 'sk-ant-oat01-SETUP-1Y';
      const slot = await tm.addSlot({ name: 'setup-673', kind: 'setup_token', value: SETUP_TOKEN });
      await tm.attachOAuth(slot.keyId, makeOAuthCreds({ accessToken: 'sk-ant-oat01-1h-oauth' }), true);

      const token = await tm.getValidAccessToken(slot.keyId, 'dispatch');
      expect(token).toBe(SETUP_TOKEN);
      // And no refresh should have been triggered — the attachment is ignored
      // for dispatch even if it were near-expiry.
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
    });

    it("'dispatch': cct/setup WITHOUT attachment returns setupToken", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'bare-setup', kind: 'setup_token', value: 'sk-ant-oat01-bare' });
      expect(await tm.getValidAccessToken(s.keyId, 'dispatch')).toBe('sk-ant-oat01-bare');
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
    });

    it("'dispatch': legacy-attachment returns attachment.accessToken and triggers refresh when near expiry", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'legacy',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({
          accessToken: 'sk-ant-oat01-stale',
          expiresAtMs: Date.now() + 60 * 60 * 1000,
        }),
        acknowledgedConsumerTosRisk: true,
      });
      const token = await tm.getValidAccessToken(s.keyId, 'dispatch');
      expect(token).toBe('sk-ant-oat01-stale-refreshed');
      expect(refreshClaudeCredentialsMock).toHaveBeenCalledTimes(1);
    });

    it("'dispatch': api_key returns slot.value", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      expect(await tm.getValidAccessToken(s.keyId, 'dispatch')).toBe('sk-ant-api03-abcdefghij');
    });

    it("'oauth-api': cct/setup WITH attachment returns attachment.accessToken", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 'setup-attached', kind: 'setup_token', value: 'sk-ant-oat01-setup' });
      await tm.attachOAuth(slot.keyId, makeOAuthCreds({ accessToken: 'sk-ant-oat01-attachment' }), true);
      expect(await tm.getValidAccessToken(slot.keyId, 'oauth-api')).toBe('sk-ant-oat01-attachment');
    });

    it("'oauth-api': cct/setup WITHOUT attachment throws NoOAuthAttachmentError", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'bare-setup', kind: 'setup_token', value: 'sk-ant-oat01-bare' });
      await expect(tm.getValidAccessToken(s.keyId, 'oauth-api')).rejects.toBeInstanceOf(mod.NoOAuthAttachmentError);
    });

    it("'oauth-api': legacy-attachment returns attachment.accessToken", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({
        name: 'legacy',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({
          accessToken: 'sk-ant-oat01-legacy',
          expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
        }),
        acknowledgedConsumerTosRisk: true,
      });
      expect(await tm.getValidAccessToken(s.keyId, 'oauth-api')).toBe('sk-ant-oat01-legacy');
    });

    it("'oauth-api': api_key throws NoOAuthAttachmentError", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'api', kind: 'api_key', value: 'sk-ant-api03-abcdefghij' });
      await expect(tm.getValidAccessToken(s.keyId, 'oauth-api')).rejects.toBeInstanceOf(mod.NoOAuthAttachmentError);
    });
  });

  // ── Issue #673 — isEligible setup-slot dispatch guard ──────

  describe('isEligible (issue #673 setup-slot dispatch guard)', () => {
    it("cct/setup with authState='refresh_failed' + setupToken remains eligible (picked by acquireLease)", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'setup-rf', kind: 'setup_token', value: 'sk-ant-oat01-rf' });
      await tm.markAuthState(s.keyId, 'refresh_failed');

      const lease = await tm.acquireLease('test:673-eligible-rf');
      try {
        // The slot was picked — confirm via activeToken identity.
        expect(tm.getActiveToken()?.keyId).toBe(s.keyId);
      } finally {
        await tm.releaseLease(lease.leaseId);
      }
    });

    it("cct/setup with authState='revoked' + setupToken remains eligible (picked by acquireLease)", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'setup-rv', kind: 'setup_token', value: 'sk-ant-oat01-rv' });
      await tm.markAuthState(s.keyId, 'revoked');

      const lease = await tm.acquireLease('test:673-eligible-rv');
      try {
        expect(tm.getActiveToken()?.keyId).toBe(s.keyId);
      } finally {
        await tm.releaseLease(lease.leaseId);
      }
    });

    it("legacy-attachment with authState='refresh_failed' remains INELIGIBLE (acquireLease skips)", async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      // Legacy-attachment slot (broken) + setup slot (healthy fallback).
      const legacy = await tm.addSlot({
        name: 'legacy-broken',
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ expiresAtMs: Date.now() + 10 * 60 * 60 * 1000 }),
        acknowledgedConsumerTosRisk: true,
      });
      const healthy = await tm.addSlot({ name: 'setup-ok', kind: 'setup_token', value: 'sk-ant-oat01-ok' });
      await tm.markAuthState(legacy.keyId, 'refresh_failed');

      const lease = await tm.acquireLease('test:673-legacy-skip');
      try {
        expect(tm.getActiveToken()?.keyId).toBe(healthy.keyId);
      } finally {
        await tm.releaseLease(lease.leaseId);
      }
    });

    it('cct/setup with active cooldownUntil still INELIGIBLE (cooldown gate independent of auth)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const cooling = await tm.addSlot({ name: 'setup-cool', kind: 'setup_token', value: 'sk-ant-oat01-cool' });
      const healthy = await tm.addSlot({ name: 'setup-ok', kind: 'setup_token', value: 'sk-ant-oat01-ok' });
      await store.mutate((snap) => {
        const st = snap.state[cooling.keyId] ?? { authState: 'healthy' as const, activeLeases: [] };
        st.cooldownUntil = new Date(Date.now() + 10 * 60_000).toISOString();
        snap.state[cooling.keyId] = st;
      });

      const lease = await tm.acquireLease('test:673-cooldown-skip');
      try {
        expect(tm.getActiveToken()?.keyId).toBe(healthy.keyId);
      } finally {
        await tm.releaseLease(lease.leaseId);
      }
    });
  });

  // ── Issue #673 — fetchAndStoreUsage uses oauth-api purpose ─

  describe('fetchAndStoreUsage (issue #673 oauth-api purpose)', () => {
    it('sends attachment.accessToken (NOT setupToken) to fetchUsage for setup+attachment slot', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const slot = await tm.addSlot({ name: 's1', kind: 'setup_token', value: 'sk-ant-oat01-SETUP-673' });
      await tm.attachOAuth(
        slot.keyId,
        makeOAuthCreds({
          accessToken: 'sk-ant-oat01-ATTACHMENT-673',
          expiresAtMs: Date.now() + 10 * 60 * 60 * 1000,
        }),
        true,
      );
      fetchUsageMock.mockReset();
      fetchUsageMock.mockResolvedValueOnce({
        snapshot: {
          fetchedAt: new Date().toISOString(),
          sevenDay: { utilization: 20, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
        nextFetchAllowedAtMs: Date.now() + 120_000,
      });
      await tm.fetchAndStoreUsage(slot.keyId);
      expect(fetchUsageMock).toHaveBeenCalledTimes(1);
      expect(fetchUsageMock.mock.calls[0][0]).toBe('sk-ant-oat01-ATTACHMENT-673');
    });

    it('no-ops and returns null for cct/setup WITHOUT attachment (early-return via NoOAuthAttachmentError path)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'bare', kind: 'setup_token', value: 'sk-ant-oat01-bare' });
      fetchUsageMock.mockReset();
      const result = await tm.fetchAndStoreUsage(s.keyId);
      expect(result).toBeNull();
      expect(fetchUsageMock).not.toHaveBeenCalled();
    });
  });

  // ── Issue #673 — regression guards from zcheck findings ───

  describe('regression guards (#673 zcheck)', () => {
    it('getValidAccessToken: throws descriptive error for unknown keyId on both purposes', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      await expect(tm.getValidAccessToken('nope', 'dispatch')).rejects.toThrow(/unknown keyId/);
      await expect(tm.getValidAccessToken('nope', 'oauth-api')).rejects.toThrow(/unknown keyId/);
    });

    it('isEligible: cct/setup with EMPTY setupToken + authState=refresh_failed is NOT dispatch-independent', async () => {
      // Guards the `setupToken.length > 0` branch in `hasDispatchIndependentOfAttachment`.
      // A setup slot with an empty setupToken must NOT bypass the authState gate,
      // because its dispatch credential is effectively missing.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      // addSlot rejects empty values, so mutate the store directly to plant
      // the degenerate fixture (empty-string setupToken). This is the only
      // reachable way to express the invariant `hasDispatchIndependentOfAttachment`
      // defends against — a migration landing such data in the registry.
      const planted = {
        kind: 'cct' as const,
        source: 'setup' as const,
        keyId: '01TESTEMPTYSETUP0000000001',
        name: 'empty',
        setupToken: '',
        createdAt: new Date().toISOString(),
      };
      await store.mutate((snap) => {
        snap.registry.slots.push(planted);
        snap.state[planted.keyId] = {
          authState: 'refresh_failed' as const,
          activeLeases: [],
        };
        if (!snap.registry.activeKeyId) snap.registry.activeKeyId = planted.keyId;
      });
      // Health-only slot is the planted empty-setup one; acquireLease must
      // not return it because the authState gate still applies.
      await expect(tm.acquireLease('test:empty-setup-ineligible')).rejects.toThrow();
    });

    it('getValidAccessToken dispatch: concurrent calls on setup+attachment never trigger attachment refresh', async () => {
      // Guards that the dispatch path for cct/setup is truly attachment-free:
      // under N concurrent callers, `refreshAccessToken` must be invoked 0 times
      // even when the attachment is near expiry (the attachment is supposed
      // to be ignored entirely on this path).
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const s = await tm.addSlot({ name: 'concurrent', kind: 'setup_token', value: 'sk-ant-oat01-SETUP' });
      // Attach near-expiry OAuth creds — dispatch must still ignore them.
      await tm.attachOAuth(
        s.keyId,
        makeOAuthCreds({
          accessToken: 'sk-ant-oat01-NEAR-EXPIRY',
          expiresAtMs: Date.now() + 60 * 1000, // 1 min — well inside the 7h refresh buffer
        }),
        true,
      );
      refreshClaudeCredentialsMock.mockReset();
      const tokens = await Promise.all(Array.from({ length: 10 }, () => tm.getValidAccessToken(s.keyId, 'dispatch')));
      expect(tokens.every((t) => t === 'sk-ant-oat01-SETUP')).toBe(true);
      expect(refreshClaudeCredentialsMock).not.toHaveBeenCalled();
    });
  });

  // ── Reaper timer ──────────────────────────────────────────

  describe('reaper timer', () => {
    it('stop() clears the interval (no throw)', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init({ startReaper: true, reaperIntervalMs: 50 });
      tm.stop();
      // If stop() did not clear the interval the process would hang; we just
      // assert no throw and re-calling stop() is a no-op.
      tm.stop();
      expect(true).toBe(true);
    });
  });

  // ── #871 — Cooldown propagation removed ─────────────────
  //
  // The shared-bucket inference (#804/#869) was deleted. A 429 marks ONLY the
  // active slot. Sibling slots' state is untouched. This test pins the new
  // contract; it would FAIL while the propagation helper still existed.
  describe('rotateOnRateLimit > no cross-slot cooldown propagation (#871)', () => {
    async function addOauthSlot(
      tm: import('../token-manager').TokenManager,
      name: string,
      accessTokenSeed: string,
    ): Promise<{ keyId: string; name: string }> {
      return await tm.addSlot({
        name,
        kind: 'oauth_credentials',
        credentials: makeOAuthCreds({ accessToken: accessTokenSeed }),
        acknowledgedConsumerTosRisk: true,
      });
    }

    async function addSixOauthSlots(
      tm: import('../token-manager').TokenManager,
    ): Promise<Array<{ keyId: string; name: string }>> {
      const out: Array<{ keyId: string; name: string }> = [];
      for (const n of ['A', 'B', 'C', 'D', 'E', 'F']) {
        out.push(await addOauthSlot(tm, n, `sk-ant-oat01-${n}`));
      }
      return out;
    }

    it('first 429 marks only the active slot; siblings remain pristine', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const [a, b, c] = await addSixOauthSlots(tm);
      await tm.rotateOnRateLimit('first', { source: 'error_string', cooldownMinutes: 60 });
      const snap = await store.load();
      expect(snap.state[a.keyId].rateLimitSource).toBe('error_string');
      expect(snap.state[a.keyId].cooldownUntil).toBeDefined();
      expect(snap.state[b.keyId].rateLimitSource).toBeUndefined();
      expect(snap.state[b.keyId].cooldownUntil).toBeUndefined();
      expect(snap.state[c.keyId].rateLimitSource).toBeUndefined();
      expect(snap.state[c.keyId].cooldownUntil).toBeUndefined();
    });

    it('second 429 within window does NOT propagate to other siblings (the bug operators reported)', async () => {
      // Production caller passes a parsed wall-clock 429 from `error_string`.
      // Prior code (#804/#869) treated this as a shared-bucket signal and
      // pre-marked every healthy sibling with `inferred_shared` cooldownUntil.
      // The new contract: only the active slot is touched. Each sibling has
      // to receive its own 429 to be marked.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const [a, b, c, d, e, f] = await addSixOauthSlots(tm);
      // 1st call: marks A, rotates active → B.
      await tm.rotateOnRateLimit('first', { source: 'error_string', cooldownMinutes: 60 });
      // 2nd call: marks B (currentId now). Same wall-clock window.
      await tm.rotateOnRateLimit('second', { source: 'error_string', cooldownMinutes: 60 });
      const snap = await store.load();
      // A and B got direct marks — that's the active-slot path; unchanged.
      expect(snap.state[a.keyId].rateLimitSource).toBe('error_string');
      expect(snap.state[a.keyId].cooldownUntil).toBeDefined();
      expect(snap.state[b.keyId].rateLimitSource).toBe('error_string');
      expect(snap.state[b.keyId].cooldownUntil).toBeDefined();
      // CRITICAL: C..F MUST remain pristine. No `inferred_shared`, no cooldown.
      for (const sib of [c, d, e, f]) {
        expect(snap.state[sib.keyId].rateLimitSource).toBeUndefined();
        expect(snap.state[sib.keyId].cooldownUntil).toBeUndefined();
      }
    });
  });

  // ── rotateOnRateLimit > atomic CAS guard (concurrent sessions) ──────────────
  //
  // Regression: when N concurrent Slack sessions all hit rate-limit on the same
  // active slot A and each calls `rotateOnRateLimit` independently, the active
  // slot used to advance the ring N times — eventually looping back to A (the
  // capped slot) and stamping bogus cooldowns on B/C/D/E along the way. The fix
  // is a CAS guard: each caller passes `expectedFromKeyId` (the slot it saw at
  // query-start). Calls observing a stale `from` slot no-op so the ring
  // advances exactly once per real rate-limit observation, atomically.
  describe('rotateOnRateLimit > atomic CAS guard (concurrent sessions)', () => {
    async function addFiveSetupSlots(
      tm: import('../token-manager').TokenManager,
    ): Promise<Array<{ keyId: string; name: string }>> {
      const out: Array<{ keyId: string; name: string }> = [];
      for (const n of ['A', 'B', 'C', 'D', 'E']) {
        out.push(await tm.addSlot({ name: n, kind: 'setup_token', value: `sk-ant-oat01-${n}` }));
      }
      return out;
    }

    it('sequential calls with stale expectedFromKeyId no-op after the first rotation', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const [a, b, c, d, e] = await addFiveSetupSlots(tm);

      // 1st call: currentId=A, expectedFromKeyId=A → match, rotate A→B, stamp A.cooldown.
      const r1 = await tm.rotateOnRateLimit('s1', {
        source: 'error_string',
        cooldownMinutes: 60,
        expectedFromKeyId: a.keyId,
      });
      expect(r1.rotated?.keyId).toBe(b.keyId);
      expect(r1.skipReason).toBeUndefined();

      // Calls 2..5: currentId=B (already advanced), expectedFromKeyId=A → mismatch, CAS skip.
      for (const tag of ['s2', 's3', 's4', 's5']) {
        const r = await tm.rotateOnRateLimit(tag, {
          source: 'error_string',
          cooldownMinutes: 60,
          expectedFromKeyId: a.keyId,
        });
        expect(r.rotated).toBeNull();
        expect(r.skipReason).toBe('cas-skipped');
      }

      const snap = await store.load();
      // Final: active=B (single rotation), only A capped, B..E pristine.
      expect(snap.registry.activeKeyId).toBe(b.keyId);
      expect(snap.state[a.keyId].cooldownUntil).toBeDefined();
      expect(snap.state[a.keyId].rateLimitSource).toBe('error_string');
      for (const sib of [b, c, d, e]) {
        expect(snap.state[sib.keyId]?.cooldownUntil).toBeUndefined();
        expect(snap.state[sib.keyId]?.rateLimitSource).toBeUndefined();
      }
    });

    it('concurrent calls with same expectedFromKeyId rotate exactly once', async () => {
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const [a, b, c, d, e] = await addFiveSetupSlots(tm);

      // Five sessions race rotateOnRateLimit; each saw slot A rate-limited.
      // CctStore.mutate runs them one at a time; the CAS guard ensures
      // only the first matches and advances.
      const results = await Promise.all([
        tm.rotateOnRateLimit('s1', {
          source: 'error_string',
          cooldownMinutes: 60,
          expectedFromKeyId: a.keyId,
        }),
        tm.rotateOnRateLimit('s2', {
          source: 'error_string',
          cooldownMinutes: 60,
          expectedFromKeyId: a.keyId,
        }),
        tm.rotateOnRateLimit('s3', {
          source: 'error_string',
          cooldownMinutes: 60,
          expectedFromKeyId: a.keyId,
        }),
        tm.rotateOnRateLimit('s4', {
          source: 'error_string',
          cooldownMinutes: 60,
          expectedFromKeyId: a.keyId,
        }),
        tm.rotateOnRateLimit('s5', {
          source: 'error_string',
          cooldownMinutes: 60,
          expectedFromKeyId: a.keyId,
        }),
      ]);

      // Exactly one rotation succeeded; the other four CAS-skipped.
      const rotated = results.filter((r) => r.rotated !== null);
      const skipped = results.filter((r) => r.skipReason === 'cas-skipped');
      expect(rotated).toHaveLength(1);
      expect(skipped).toHaveLength(4);
      expect(rotated[0].rotated?.keyId).toBe(b.keyId);

      // Final state: active landed on B once and stayed there. B..E remain pristine —
      // critically NOT spuriously cooled-down as in the pre-fix bug.
      const snap = await store.load();
      expect(snap.registry.activeKeyId).toBe(b.keyId);
      expect(snap.state[a.keyId].cooldownUntil).toBeDefined();
      for (const sib of [b, c, d, e]) {
        expect(snap.state[sib.keyId]?.cooldownUntil).toBeUndefined();
        expect(snap.state[sib.keyId]?.rateLimitSource).toBeUndefined();
      }
    });

    it('omitting expectedFromKeyId preserves legacy behavior (no CAS guard)', async () => {
      // Manual rotation paths (CLI / dashboard "rotate now" button) don't carry
      // a query-start snapshot. Backward-compat: omit `expectedFromKeyId` and
      // the call always operates on whichever slot is active right now.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const [, b] = await addFiveSetupSlots(tm);

      const r = await tm.rotateOnRateLimit('manual', { source: 'manual' });
      expect(r.rotated?.keyId).toBe(b.keyId);
      expect(r.skipReason).toBeUndefined();
    });

    it('expectedFromKeyId matching but no eligible replacement → no-eligible', async () => {
      // Single eligible slot; mark it active. The CAS matches but there is
      // nothing to rotate to.
      const { mod, storeMod } = await importSut();
      const store = new storeMod.CctStore(path.join(tmp, 'cct-store.json'));
      const tm = new mod.TokenManager(store);
      await tm.init();
      const a = await tm.addSlot({ name: 'A', kind: 'setup_token', value: 'sk-ant-oat01-only' });

      const r = await tm.rotateOnRateLimit('s1', {
        source: 'error_string',
        cooldownMinutes: 60,
        expectedFromKeyId: a.keyId,
      });
      expect(r.rotated).toBeNull();
      expect(r.skipReason).toBe('no-eligible');
    });
  });
});
