import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The settings page Claude Code 키 tab, server half: an admin reads who may take their llmux key out with `key`
 * (off for everyone by default) and flips one person. Only an admin signed in with Slack; a change needs admin mode
 * and CSRF. Turning a person off who was on rotates the key soma-work holds for them, so the one they took dies.
 */

const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: 'test-token',
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../admin-utils', () => ({ isAdminUser: (id: string) => id === 'U_ADMIN' }));
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => [] }),
}));

const held: Record<string, { id: string; issuedAtMs: number; rotatedAtMs?: number }> = {};
let keyFileDamaged = false;
const retireHeldTenantKey = vi.fn();
const listUnheldTenantKeys = vi.fn();
const rotateUnheldTenantKey = vi.fn();
vi.mock('../../auth/llmux-tenant-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/llmux-tenant-keys')>()),
  describeTenantKey: (userId: string) => {
    if (keyFileDamaged) throw new Error('llmux-tenant-keys.json cannot be read: lmk-secret-context');
    return held[userId]
      ? { ...held[userId], keyPrefix: 'lmk-xxxx', name: userId, baseUrl: 'http://127.0.0.1:3456' }
      : null;
  },
  retireHeldTenantKey: (...args: unknown[]) => retireHeldTenantKey(...args),
  listUnheldTenantKeys: (...args: unknown[]) => listUnheldTenantKeys(...args),
  rotateUnheldTenantKey: (...args: unknown[]) => rotateUnheldTenantKey(...args),
}));

describe('llmux key access routes (Claude Code 키 tab)', () => {
  let stopWebServer: any;
  let inject: any;
  let access: Record<string, boolean>;
  let pending: Record<string, boolean>;
  let writes: Array<[string, boolean]>;

  beforeEach(async () => {
    vi.resetModules();
    for (const k of Object.keys(held)) delete held[k];
    keyFileDamaged = false;
    held.U_ALICE = { id: 'k-alice', issuedAtMs: 1_000, rotatedAtMs: 2_000 };
    retireHeldTenantKey.mockReset();
    retireHeldTenantKey.mockImplementation(async (userId: string) => (held[userId] ? 'rotated' : 'none'));
    listUnheldTenantKeys.mockReset();
    listUnheldTenantKeys.mockResolvedValue({ ok: true, keys: [{ id: 'k-hand', name: 'jamie-laptop' }] });
    rotateUnheldTenantKey.mockReset();
    rotateUnheldTenantKey.mockResolvedValue('rotated');
    access = {};
    pending = {};
    writes = [];
    const webServer = await import('../web-server');
    stopWebServer = webServer.stopWebServer;
    inject = webServer.injectWebServer;
    const secrets = await import('../secrets-routes');
    secrets.setSecretsUserSourceForTests(() => [
      { userId: 'U_ADMIN', slackDisplayName: 'Admin', accepted: true },
      { userId: 'U_ALICE', slackDisplayName: 'Alice', accepted: true },
      { userId: 'U_PENDING', slackDisplayName: 'Pending', accepted: false },
    ]);
    const routes = await import('../llmux-key-access-routes');
    routes.setLlmuxKeyAccessStoreForTests({
      getLlmuxKeyAccess: (id: string) => access[id] === true,
      setLlmuxKeyAccess: (id: string, on: boolean) => {
        writes.push([id, on]);
        access[id] = on;
      },
      getLlmuxKeyRevokePending: (id: string) => pending[id] === true,
      setLlmuxKeyRevokePending: (id: string, on: boolean) => {
        pending[id] = on;
      },
      getUserSettings: (id: string) => ({ slackName: `${id} name`, email: `${id}@example.com` }),
    });
    await webServer.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    (await import('../secrets-routes')).setSecretsUserSourceForTests(null);
    (await import('../llmux-key-access-routes')).setLlmuxKeyAccessStoreForTests(null);
    await stopWebServer();
  });

  async function signIn(slackUserId: string) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string, 'content-type': 'application/json' };
  }
  async function call(method: string, url: string, headers: Record<string, string>, payload?: unknown) {
    const { 'content-type': type, ...rest } = headers;
    const sent = payload === undefined ? rest : { ...rest, ...(type ? { 'content-type': type } : {}) };
    const res = await inject({ method, url, headers: sent, ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode as number, body: JSON.parse(res.body || 'null') };
  }

  it('an admin reads every accepted person: off by default (admins too), and the key soma-work holds for them', async () => {
    const res = await call('GET', '/api/settings/llmux-keys', await signIn('U_ADMIN'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      users: [
        { id: 'U_ADMIN', name: 'Admin', admin: true, access: false, revokePending: false, key: null },
        {
          id: 'U_ALICE',
          name: 'Alice',
          admin: false,
          access: false,
          revokePending: false,
          key: { id: 'k-alice', issuedAtMs: 1_000, rotatedAtMs: 2_000 },
        },
      ],
      bulkRotation: null,
      bulkRotationUnreadable: false,
    });
    // Metadata only — never the secret or its prefix.
    expect(JSON.stringify(res.body)).not.toContain('lmk-');
  });

  it('carries the one-time rotation pass as its marker records it, once it ran', async () => {
    const { DATA_DIR } = await import('../../env-paths');
    const { ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER } = await import('../../deploy/rotate-llmux-tenant-keys-once');
    const marker = {
      version: 1,
      done: true,
      runs: 1,
      at: '2026-12-03T10:01:00.000Z',
      rotated: ['U_ALICE'],
      revoked: [],
      failed: [],
      untouched: [{ id: 'k-hand', name: 'jamie-laptop' }],
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER);
    fs.writeFileSync(file, JSON.stringify(marker));
    try {
      const res = await call('GET', '/api/settings/llmux-keys', await signIn('U_ADMIN'));
      expect(res.body.bulkRotation).toEqual(marker);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('turning a person on saves it and touches no key', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const res = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, rotation: 'none', user: { id: 'U_ALICE', access: true } });
    expect(writes).toEqual([['U_ALICE', true]]);
    expect(retireHeldTenantKey).not.toHaveBeenCalled();
  });

  it('turning off a person who was on rotates the key soma-work holds for them (the one they took dies)', async () => {
    access.U_ALICE = true;
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const res = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rotation: 'rotated', user: { id: 'U_ALICE', access: false } });
    expect(retireHeldTenantKey).toHaveBeenCalledWith('U_ALICE', { name: 'U_ALICE name', email: 'U_ALICE@example.com' });
    expect(pending.U_ALICE).toBe(false);
  });

  it('a rotation the bot could not save is told apart; the key they took is dead, so nothing stays pending', async () => {
    access.U_ALICE = true;
    retireHeldTenantKey.mockResolvedValueOnce('unsaved');
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const res = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(res.body).toMatchObject({ ok: true, rotation: 'unsaved', user: { access: false, revokePending: false } });
  });

  it('a key file that cannot be read: the people still show, marked so — not as people without a key', async () => {
    keyFileDamaged = true;
    const res = await call('GET', '/api/settings/llmux-keys', await signIn('U_ADMIN'));
    expect(res.status).toBe(200);
    expect(res.body.users[1]).toMatchObject({ id: 'U_ALICE', key: null, keyUnreadable: true });
    expect(JSON.stringify(res.body)).not.toContain('lmk-');
  });

  it('a failed rotation keeps the switch off and is remembered; switching off again retries it until it works', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    access.U_ALICE = true;
    retireHeldTenantKey.mockResolvedValueOnce('failed');
    const first = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(first.body).toMatchObject({ rotation: 'failed', user: { access: false, revokePending: true } });
    expect(access.U_ALICE).toBe(false);

    // Off → off is not a no-op while a revocation is pending: it retries.
    const retry = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(retry.body).toMatchObject({ rotation: 'rotated', user: { revokePending: false } });
    expect(retireHeldTenantKey).toHaveBeenCalledTimes(2);
  });

  it('an admin-revoked key counts as handled; turning someone back on clears a pending revocation', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    access.U_ALICE = true;
    retireHeldTenantKey.mockResolvedValueOnce('revoked');
    const res = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(res.body).toMatchObject({ rotation: 'revoked', user: { revokePending: false } });

    pending.U_ALICE = true;
    const on = await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: true });
    expect(on.body).toMatchObject({ rotation: 'none', user: { access: true, revokePending: false } });
  });

  it('saves off and a pending revocation before rotating, so a restart mid-rotation still shows the retry', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    access.U_ALICE = true;
    const seen: Array<[boolean | undefined, boolean | undefined]> = [];
    retireHeldTenantKey.mockImplementationOnce(async () => {
      seen.push([access.U_ALICE, pending.U_ALICE]);
      return 'rotated';
    });
    await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(seen).toEqual([[false, true]]);
    expect(pending.U_ALICE).toBe(false);
  });

  it('a failed rotation does not mark pending when the person was turned back on meanwhile', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    access.U_ALICE = true;
    retireHeldTenantKey.mockImplementationOnce(async () => {
      access.U_ALICE = true; // an admin switched them on again while llmux was slow
      return 'failed';
    });
    await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false });
    expect(pending.U_ALICE).toBe(false);
  });

  it('nothing to rotate: off → off with nothing pending touches no key; no key held answers none', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    expect((await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: false })).body.rotation).toBe('none');
    expect(retireHeldTenantKey).not.toHaveBeenCalled();
    access.U_ADMIN = true;
    expect((await call('PUT', '/api/settings/llmux-keys/U_ADMIN', h, { access: false })).body.rotation).toBe('none');
    expect(pending.U_ADMIN).toBe(false);
  });

  it('refuses a body that is not a boolean and a person who is not an accepted user', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    for (const value of ['true', 1, null, undefined]) {
      expect((await call('PUT', '/api/settings/llmux-keys/U_ALICE', h, { access: value })).status).toBe(400);
    }
    expect((await call('PUT', '/api/settings/llmux-keys/U_PENDING', h, { access: true })).status).toBe(404);
    expect((await call('PUT', '/api/settings/llmux-keys/U_NOBODY', h, { access: true })).status).toBe(404);
    expect(writes).toEqual([]);
  });

  it('lists the llmux keys soma-work does not hold (ids and names) — or says llmux could not be read', async () => {
    const admin = await signIn('U_ADMIN');
    const res = await call('GET', '/api/settings/llmux-keys/unheld', admin);
    expect(res).toEqual({ status: 200, body: { keys: [{ id: 'k-hand', name: 'jamie-laptop' }] } });
    listUnheldTenantKeys.mockResolvedValueOnce({ ok: false, reason: 'ECONNREFUSED' });
    const down = await call('GET', '/api/settings/llmux-keys/unheld', admin);
    expect(down.status).toBe(502);
    expect(down.body.error).toContain('llmux');
  });

  it('rotates one of them on request — admin mode and CSRF — and says what happened', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const res = await call('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', h, {});
    expect(res).toEqual({ status: 200, body: { ok: true, result: 'rotated' } });
    expect(rotateUnheldTenantKey).toHaveBeenCalledWith('k-hand');

    rotateUnheldTenantKey.mockResolvedValueOnce('refused');
    expect((await call('POST', '/api/settings/llmux-keys/unheld/k-held/rotate', h, {})).status).toBe(409);
    rotateUnheldTenantKey.mockResolvedValueOnce('failed');
    const failed = await call('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', h, {});
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain('이전 키가 아직 쓰입니다');
    // Sent but unanswered: it may have happened — the answer does not promise the old key still works.
    rotateUnheldTenantKey.mockResolvedValueOnce('unconfirmed');
    const unsure = await call('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', h, {});
    expect(unsure.status).toBe(502);
    expect(unsure.body.error).toContain('이미 교체됐을 수 있습니다');
    expect(unsure.body.error).not.toContain('아직 쓰입니다');
  });

  it('the unheld keys: not an admin, the viewer token, no admin mode or a wrong CSRF token — refused, nothing rotated', async () => {
    const alice = await signIn('U_ALICE');
    expect((await call('GET', '/api/settings/llmux-keys/unheld', alice)).status).toBe(403);
    expect(
      (await call('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', { ...alice, 'x-admin-mode': 'on' }, {}))
        .status,
    ).toBe(403);
    const token = await inject({
      method: 'GET',
      url: '/api/settings/llmux-keys/unheld',
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(token.statusCode).toBe(403);
    expect(
      (await call('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', await signIn('U_ADMIN'), {})).status,
    ).toBe(403);
    const noCsrf = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on', 'x-csrf-token': 'wrong' };
    expect((await call('POST', '/api/settings/llmux-keys/unheld/k-hand/rotate', noCsrf, {})).status).toBe(403);
    expect(listUnheldTenantKeys).not.toHaveBeenCalled();
    expect(rotateUnheldTenantKey).not.toHaveBeenCalled();
  });

  it('a person who is not an admin, the viewer token, and a change without admin mode are refused', async () => {
    const alice = await signIn('U_ALICE');
    expect((await call('GET', '/api/settings/llmux-keys', alice)).status).toBe(403);
    expect((await call('PUT', '/api/settings/llmux-keys/U_ALICE', alice, { access: true })).status).toBe(403);
    // Valid session, valid CSRF and admin mode on — still not an admin.
    const aliceInMode = { ...alice, 'x-admin-mode': 'on' };
    expect((await call('PUT', '/api/settings/llmux-keys/U_ALICE', aliceInMode, { access: true })).status).toBe(403);
    const token = await inject({
      method: 'GET',
      url: '/api/settings/llmux-keys',
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(token.statusCode).toBe(403);
    const noMode = await signIn('U_ADMIN');
    expect((await call('PUT', '/api/settings/llmux-keys/U_ALICE', noMode, { access: true })).status).toBe(403);
    const noCsrf = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on', 'x-csrf-token': 'wrong' };
    expect((await call('PUT', '/api/settings/llmux-keys/U_ALICE', noCsrf, { access: true })).status).toBe(403);
    expect(writes).toEqual([]);
  });
});
