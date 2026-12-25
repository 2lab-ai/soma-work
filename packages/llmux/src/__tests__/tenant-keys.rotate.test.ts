import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkTenantKey,
  describeTenantKey,
  ensureTenantKey,
  retireHeldTenantKey,
  rotateTenantKey,
  setLlmuxSettings,
  storedTenantKey,
  useSettingsFile,
  useTenantKeysFile,
} from './harness';

function okResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const LOCAL = 'http://localhost:3456';
const KEYS_URL = `${LOCAL}/llmux/keys`;
const NEW_URL = `${LOCAL}/llmux/keys/new`;
const ROTATE_URL = `${LOCAL}/llmux/keys/rotate`;

/** `POST /llmux/keys/new` success payload (llmux `keys_new_endpoint`). */
const ISSUED = {
  ok: true,
  id: 'k-1',
  name: 'Zhuge (U1)',
  kind: 'default',
  key_prefix: 'lmk-old1',
  suspended: false,
  revoked_at_ms: null,
  key: 'lmk-old1-secret',
};

/** `POST /llmux/keys/rotate` success payload (llmux `keys_rotate_endpoint`: the secret sits in `.key.key`). */
function rotatedDoc(id: string, secret: string) {
  return {
    ok: true,
    key: { id, name: 'Zhuge (U1)', key_prefix: secret.slice(0, 8), revoked_at_ms: null, key: secret },
  };
}

describe('llmux tenant keys — `key rotate` and stale-key detection', () => {
  let dir: string;
  let storePath: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-tenant-keys-rotate-'));
    storePath = path.join(dir, 'llmux-tenant-keys.json');
    useSettingsFile(path.join(dir, 'auth-runtime.json'));
    useTenantKeysFile(storePath);
    setLlmuxSettings({ baseUrl: LOCAL, apiKey: 'admin-key' });
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const urlsOf = () => fetchMock.mock.calls.map((c) => c[0]);

  /** Seed the store with an issued key (k-1 / lmk-old1-secret), then clear the call log. */
  async function seedIssuedKey() {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/llmux/keys') ? okResponse({ keys: [] }) : okResponse(ISSUED),
    );
    await ensureTenantKey('U1', { name: 'Zhuge' });
    fetchMock.mockReset();
  }

  // ===== rotateTenantKey =====

  it('rotates the stored key in place: one rotate call, new secret stored and served', async () => {
    await seedIssuedKey();
    const issuedAtMs = describeTenantKey('U1')?.issuedAtMs;
    fetchMock.mockResolvedValue(okResponse(rotatedDoc('k-1', 'lmk-new1-secret')));

    await expect(rotateTenantKey('U1', { name: 'Zhuge' })).resolves.toEqual({
      ok: true,
      lease: { secret: 'lmk-new1-secret', baseUrl: LOCAL },
    });

    expect(urlsOf()).toEqual([ROTATE_URL]);
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers['x-api-key']).toBe('admin-key');
    expect(JSON.parse(init.body)).toEqual({ id: 'k-1' });

    // Same llmux id (usage history continues), new secret, rotation stamped.
    const meta = describeTenantKey('U1');
    expect(meta).toMatchObject({ id: 'k-1', keyPrefix: 'lmk-new1', issuedAtMs });
    expect(meta?.rotatedAtMs).toEqual(expect.any(Number));
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    expect(persisted.tenants.U1[LOCAL].secret).toBe('lmk-new1-secret');

    // Dispatches pick the new secret up from the store — no further llmux traffic.
    fetchMock.mockClear();
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to issuing a new key when the stored id is gone from llmux entirely (404, not listed)', async () => {
    await seedIssuedKey();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === ROTATE_URL) return okResponse({ error: { message: 'client key not found' } }, 404);
      if (url === KEYS_URL) return okResponse({ keys: [] });
      return okResponse({ ...ISSUED, id: 'k-2', key_prefix: 'lmk-new2', key: 'lmk-new2-secret' });
    });

    await expect(rotateTenantKey('U1', { name: 'Zhuge' })).resolves.toEqual({
      ok: true,
      lease: { secret: 'lmk-new2-secret', baseUrl: LOCAL },
    });
    expect(urlsOf()).toEqual([ROTATE_URL, KEYS_URL, KEYS_URL, NEW_URL]);
    expect(describeTenantKey('U1')).toMatchObject({ id: 'k-2', keyPrefix: 'lmk-new2' });
  });

  it('refuses to replace a key an admin revoked — no new key is created (revocation holds)', async () => {
    await seedIssuedKey();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === ROTATE_URL) return okResponse({ error: { message: 'client key not found' } }, 404);
      if (url === KEYS_URL) return okResponse({ keys: [{ id: 'k-1', name: 'Zhuge (U1)', revoked_at_ms: 1 }] });
      return okResponse({ ...ISSUED, id: 'k-2', key: 'lmk-should-not-exist' });
    });

    await expect(rotateTenantKey('U1', { name: 'Zhuge' })).resolves.toEqual({ ok: false, reason: 'revoked' });
    expect(urlsOf()).toEqual([ROTATE_URL, KEYS_URL]);
    expect(describeTenantKey('U1')).toMatchObject({ id: 'k-1', keyPrefix: 'lmk-old1' });
  });

  it('a 404 whose listing cannot be read fails without creating a key', async () => {
    await seedIssuedKey();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === ROTATE_URL) return okResponse({ error: { message: 'client key not found' } }, 404);
      if (url === KEYS_URL) return okResponse({ error: 'boom' }, 500);
      return okResponse({ ...ISSUED, id: 'k-2', key: 'lmk-should-not-exist' });
    });

    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(urlsOf()).toEqual([ROTATE_URL, KEYS_URL]);
  });

  it('with no stored key, reclaims the user’s live llmux key by rotating it (no second tenant)', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === KEYS_URL) return okResponse({ keys: [{ id: 'k-live', name: 'Zhuge (U1)', revoked_at_ms: null }] });
      return okResponse(rotatedDoc('k-live', 'lmk-live-secret'));
    });

    await expect(rotateTenantKey('U1', { name: 'Zhuge' })).resolves.toEqual({
      ok: true,
      lease: { secret: 'lmk-live-secret', baseUrl: LOCAL },
    });
    expect(urlsOf()).toEqual([KEYS_URL, ROTATE_URL]);
  });

  it('keeps the old key when llmux refuses the rotation (non-404), and reports failure', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValue(okResponse({ error: { message: 'boom' } }, 500));

    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(urlsOf()).toEqual([ROTATE_URL]);
    // Nothing was replaced: the stored secret is still the one served.
    fetchMock.mockClear();
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-old1-secret', baseUrl: LOCAL });
  });

  it('an explicit rotate is not suppressed by an earlier failed issuance', async () => {
    fetchMock.mockResolvedValue(okResponse({}, 500));
    await expect(ensureTenantKey('U1')).resolves.toBeNull(); // negative-cached now
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) =>
      url === KEYS_URL ? okResponse({ keys: [] }) : okResponse(ISSUED),
    );

    await expect(rotateTenantKey('U1', { name: 'Zhuge' })).resolves.toEqual({
      ok: true,
      lease: { secret: 'lmk-old1-secret', baseUrl: LOCAL },
    });
    expect(urlsOf()).toEqual([KEYS_URL, NEW_URL]);
  });

  it('serializes rotations queued behind an in-flight issuance — the store ends on llmux’s live secret', async () => {
    let releaseIssue!: (res: Response) => void;
    const issueGate = new Promise<Response>((resolve) => {
      releaseIssue = resolve;
    });
    let rotations = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url === KEYS_URL) return Promise.resolve(okResponse({ keys: [] }));
      if (url === NEW_URL) return issueGate;
      rotations += 1;
      const n = rotations;
      // The first rotation answers slowly: if both ran at once it would land last.
      return new Promise<Response>((resolve) =>
        setTimeout(() => resolve(okResponse(rotatedDoc('k-1', `lmk-rot${n}-secret`))), n === 1 ? 30 : 0),
      );
    });

    const issued = ensureTenantKey('U1', { name: 'Zhuge' });
    const first = rotateTenantKey('U1');
    const second = rotateTenantKey('U1');
    releaseIssue(okResponse(ISSUED));

    await issued;
    await expect(first).resolves.toEqual({ ok: true, lease: { secret: 'lmk-rot1-secret', baseUrl: LOCAL } });
    await expect(second).resolves.toEqual({ ok: true, lease: { secret: 'lmk-rot2-secret', baseUrl: LOCAL } });
    // llmux's last rotation is the live secret, and the store holds exactly that.
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-rot2-secret', baseUrl: LOCAL });
  });

  it('a plain `key` lookup during a rotation waits for it and gets the NEW secret, never the dying one', async () => {
    await seedIssuedKey();
    let releaseRotate!: (res: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          releaseRotate = resolve;
        }),
    );

    const rotating = rotateTenantKey('U1');
    const lookup = ensureTenantKey('U1');
    releaseRotate(okResponse(rotatedDoc('k-1', 'lmk-new9-secret')));

    await rotating;
    await expect(lookup).resolves.toEqual({ secret: 'lmk-new9-secret', baseUrl: LOCAL });
  });

  it('a rotation without an answer: the secret may be dead, so the next use rotates again — a restart in between too', async () => {
    await seedIssuedKey();
    fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));
    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });

    useTenantKeysFile(storePath);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okResponse(rotatedDoc('k-1', 'lmk-new1-secret')));
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
    expect(urlsOf()).toEqual([ROTATE_URL]);
    fetchMock.mockClear();
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('while such a key cannot be rotated the caller gets none (the shared key), not one that may be dead', async () => {
    await seedIssuedKey();
    fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));
    await rotateTenantKey('U1');
    await expect(ensureTenantKey('U1')).resolves.toBeNull();

    // Turns do not each ask a llmux that is down, and the shared key does not long outlast the failure.
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okResponse(rotatedDoc('k-1', 'lmk-new1-secret')));
    await expect(ensureTenantKey('U1')).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
    now.mockRestore();
  });

  it('a rotation answered without a secret, and a bot that dies before the answer, are rotated again too', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValue(okResponse({ ok: true, key: { id: 'k-1' } }));
    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
    await expect(ensureTenantKey('U1')).resolves.toBeNull();

    // The answer never comes while the bot lives: what the next one finds is the file as it was when it asked.
    let asked = '';
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => {
      asked = fs.readFileSync(storePath, 'utf-8');
      return okResponse(rotatedDoc('k-1', 'lmk-new1-secret'));
    });
    await rotateTenantKey('U1');
    fs.writeFileSync(storePath, asked);
    useTenantKeysFile(storePath);
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(okResponse(rotatedDoc('k-1', 'lmk-new2-secret')));
    await expect(ensureTenantKey('U1')).resolves.toMatchObject({ secret: expect.stringMatching(/^lmk-new/) });
    expect(urlsOf()).toEqual([ROTATE_URL]);
  });

  it('one an admin revoked meanwhile stays refused: its owner is not moved to the shared key', async () => {
    await seedIssuedKey();
    fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));
    await rotateTenantKey('U1');
    useTenantKeysFile(storePath);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) =>
      url === KEYS_URL
        ? okResponse({ keys: [{ id: 'k-1', name: 'Zhuge (U1)', revoked_at_ms: 1 }] })
        : okResponse({ error: { message: 'no such key' } }, 404),
    );
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-old1-secret', baseUrl: LOCAL });
    expect(urlsOf()).toEqual([ROTATE_URL, KEYS_URL]);
  });

  it('a surface that only looks is not given such a key', async () => {
    await seedIssuedKey();
    fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));
    await rotateTenantKey('U1');
    await expect(storedTenantKey('U1')).resolves.toBeNull();
  });

  it('a rotation llmux refused leaves the key as good as it was, on disk too', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValue(okResponse({ error: { message: 'busy' } }, 500));
    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
    useTenantKeysFile(storePath);
    fetchMock.mockClear();
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-old1-secret', baseUrl: LOCAL });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a rotation that never reached llmux leaves the key as good as it was', async () => {
    await seedIssuedKey();
    fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-old1-secret', baseUrl: LOCAL });
  });

  it('an admin key that carries a person’s id in its name is not taken for theirs', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === KEYS_URL
        ? okResponse({ keys: [{ id: 'k-admin', name: 'Zhuge (U1)', kind: 'admin', revoked_at_ms: null }] })
        : okResponse(ISSUED),
    );
    await expect(ensureTenantKey('U1', { name: 'Zhuge' })).resolves.toEqual({
      secret: 'lmk-old1-secret',
      baseUrl: LOCAL,
    });
    expect(urlsOf()).toEqual([KEYS_URL, NEW_URL]);
  });

  it('a row of the person’s key without an id is not “no key”: none is created beside it', async () => {
    fetchMock.mockResolvedValue(okResponse({ keys: [{ name: 'Zhuge (U1)', kind: 'default', revoked_at_ms: null }] }));
    await expect(ensureTenantKey('U1', { name: 'Zhuge' })).resolves.toBeNull();
    expect(urlsOf()).toEqual([KEYS_URL]);
  });

  it('never throws: unreachable llmux → failed', async () => {
    await seedIssuedKey();
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
  });

  // ===== checkTenantKey =====

  it('reports `valid` when llmux still holds the stored secret', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValue(
      okResponse({ keys: [{ id: 'k-1', name: 'Zhuge (U1)', key_prefix: 'lmk-old1', revoked_at_ms: null }] }),
    );
    await expect(checkTenantKey('U1')).resolves.toBe('valid');
    expect(urlsOf()).toEqual([KEYS_URL]);
  });

  it('reports `stale` when the key was rotated outside soma-work (prefix moved on)', async () => {
    await seedIssuedKey();
    // The 2026-11-23 incident: an admin ran `llmux key rotate` — same id, new prefix.
    fetchMock.mockResolvedValue(
      okResponse({ keys: [{ id: 'k-1', name: 'Zhuge (U1)', key_prefix: 'lmk-NEWP', revoked_at_ms: null }] }),
    );
    await expect(checkTenantKey('U1')).resolves.toBe('stale');
  });

  it('reports `revoked` when an admin revoked the stored id, `stale` when the id is gone', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValueOnce(
      okResponse({ keys: [{ id: 'k-1', name: 'Zhuge (U1)', key_prefix: 'lmk-old1', revoked_at_ms: 5 }] }),
    );
    await expect(checkTenantKey('U1')).resolves.toBe('revoked');
    fetchMock.mockResolvedValueOnce(okResponse({ keys: [] }));
    await expect(checkTenantKey('U1')).resolves.toBe('stale');
  });

  it('reports `unknown` when it cannot tell (no stored key, listing error, network error)', async () => {
    // Nothing stored: llmux is asked only whether an admin took their key away.
    fetchMock.mockResolvedValueOnce(okResponse({ keys: [] }));
    await expect(checkTenantKey('U1')).resolves.toBe('unknown');
    expect(urlsOf()).toEqual([KEYS_URL]);

    await seedIssuedKey();
    fetchMock.mockResolvedValueOnce(okResponse({ error: 'forbidden' }, 403));
    await expect(checkTenantKey('U1')).resolves.toBe('unknown');
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(checkTenantKey('U1')).resolves.toBe('unknown');
  });
  // ===== retireHeldTenantKey (the dashboard switch-off) =====

  it('retireHeldTenantKey rotates the held key in place and stores the new secret', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValue(okResponse(rotatedDoc('k-1', 'lmk-new1-secret')));

    await expect(retireHeldTenantKey('U1', { name: 'Zhuge' })).resolves.toBe('rotated');

    expect(urlsOf()).toEqual([ROTATE_URL]);
    expect(describeTenantKey('U1')).toMatchObject({ id: 'k-1', keyPrefix: 'lmk-new1' });
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
  });

  it('retireHeldTenantKey with no key held asks llmux nothing and creates nothing', async () => {
    await expect(retireHeldTenantKey('U1')).resolves.toBe('none');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retireHeldTenantKey waits for a first issuance in flight and rotates that key — the one about to be DMed', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url === KEYS_URL) return okResponse({ keys: [] });
      if (url === NEW_URL) {
        await gate;
        return okResponse(ISSUED);
      }
      return okResponse(rotatedDoc('k-1', 'lmk-new1-secret'));
    });
    const issuing = ensureTenantKey('U1', { name: 'Zhuge' });
    await new Promise((r) => setTimeout(r, 0));
    const retiring = retireHeldTenantKey('U1');
    release();

    await expect(issuing).resolves.toEqual({ secret: 'lmk-old1-secret', baseUrl: LOCAL });
    await expect(retiring).resolves.toBe('rotated');
    expect(urlsOf()).toEqual([KEYS_URL, NEW_URL, ROTATE_URL]);
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
  });

  it('retireHeldTenantKey reports a refused rotation as failed and keeps the stored key', async () => {
    await seedIssuedKey();
    fetchMock.mockResolvedValue(okResponse({ error: 'boom' }, 500));
    await expect(retireHeldTenantKey('U1')).resolves.toBe('failed');
    expect(describeTenantKey('U1')).toMatchObject({ id: 'k-1', keyPrefix: 'lmk-old1' });
  });
});
