/** The tenant key file: what a failed save and a damaged file do. llmux shows a secret once, so a lost one is lost. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkTenantKey,
  describeTenantKey,
  ensureTenantKey,
  listUnheldTenantKeys,
  planTenantKeyRotation,
  retireHeldTenantKey,
  rotateTenantKey,
  rotateUnheldTenantKey,
  setLlmuxSettings,
  storedTenantKey,
  useSettingsFile,
  useTenantKeysFile,
} from './harness';

/** Makes saves fail as a full disk does. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock('@soma/common/atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@soma/common/atomic-write')>();
  return {
    ...actual,
    atomicWriteJson: (...args: Parameters<typeof actual.atomicWriteJson>) => {
      if (disk.full) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      actual.atomicWriteJson(...args);
    },
  };
});

const LOCAL = 'http://localhost:3456';
const record = (id: string, secret: string) => ({
  id,
  secret,
  keyPrefix: secret.slice(0, 8),
  name: `Someone (${id})`,
  baseUrl: LOCAL,
  issuedAtMs: 1,
});
/** What an older build left on disk. */
const STORE = { version: 2, tenants: { U1: { [LOCAL]: record('k-1', 'lmk-aaaa-1') } } };
const DAMAGED = '{"version":2,"tenants":{"U1":{"http://localhost:3456":{"id":"k-1","secret":"lmk-aaaa-1"';

describe('the tenant key file', () => {
  let dir: string;
  let file: string;
  /** The live llmux keys; a rotation gives the next secret. */
  let keys: Array<{ id: string; name: string; key_prefix: string; revoked_at_ms: null }>;
  let posts: string[];
  let onPost: (url: string) => void;

  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-tenant-store-'));
    file = path.join(dir, 'llmux-tenant-keys.json');
    fs.writeFileSync(file, JSON.stringify(STORE));
    useSettingsFile(path.join(dir, 'auth-runtime.json'));
    setLlmuxSettings({ baseUrl: LOCAL, apiKey: 'admin-key' });
    useTenantKeysFile(file);
    keys = [{ id: 'k-1', name: 'Someone (U1)', key_prefix: 'lmk-aaaa', revoked_at_ms: null }];
    posts = [];
    onPost = () => {};
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { method: string; body?: string }) => {
        if (init.method === 'GET') return answer({ keys });
        posts.push(url.replace(LOCAL, ''));
        onPost(url);
        n += 1;
        const secret = `lmk-new${n}-secret`;
        const body = JSON.parse(init.body ?? '{}');
        if (url.endsWith('/rotate'))
          return answer({ key: { id: body.id, key_prefix: secret.slice(0, 8), key: secret } });
        return answer({ id: `k-new${n}`, key_prefix: secret.slice(0, 8), key: secret });
      }),
    );
  });

  afterEach(() => {
    disk.full = false;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("an older build's file loads as it is, and what is saved keeps its shape", async () => {
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-aaaa-1', baseUrl: LOCAL });
    await ensureTenantKey('U2', { name: 'Two' });
    expect(saved()).toEqual({
      version: 2,
      tenants: {
        U1: STORE.tenants.U1,
        U2: { [LOCAL]: expect.objectContaining({ id: 'k-new1', secret: 'lmk-new1-secret', name: 'Two (U2)' }) },
      },
    });
    for (const f of [file, `${file}.bak`]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });

  it('the flat file of the first builds is read and saved in the shape of today', async () => {
    const { baseUrl: _none, ...nowhere } = record('k-3', 'lmk-cccc-3');
    const first = { U1: { ...record('k-1', 'lmk-aaaa-1'), baseUrl: `${LOCAL}/` }, U3: nowhere };
    fs.writeFileSync(file, JSON.stringify({ version: 1, tenants: first }));
    useTenantKeysFile(file);
    // Found under the address without its slash: a miss would rotate a key that works.
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-aaaa-1', baseUrl: LOCAL });
    expect(posts).toEqual([]);
    // Nobody knows which llmux this one belongs to: it is issued again.
    await expect(ensureTenantKey('U3')).resolves.toMatchObject({ secret: 'lmk-new1-secret' });
    expect(saved()).toMatchObject({
      version: 2,
      tenants: { U1: { [LOCAL]: { id: 'k-1', baseUrl: LOCAL } }, U3: { [LOCAL]: { id: 'k-new1' } } },
    });
  });

  describe('a save that fails', () => {
    it('is found before the rotation: the key is left alone, in llmux too', async () => {
      disk.full = true;
      await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
      await expect(retireHeldTenantKey('U1')).resolves.toBe('failed');
      expect(posts).toEqual([]);
      await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-aaaa-1', baseUrl: LOCAL });
    });

    it('after llmux already rotated: the new key is used and marked unsaved, until a save works', async () => {
      onPost = () => {
        disk.full = true;
      };
      const lease = { secret: 'lmk-new1-secret', baseUrl: LOCAL };
      await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: true, lease: { ...lease, unsaved: true } });
      await expect(ensureTenantKey('U1')).resolves.toEqual({ ...lease, unsaved: true });
      expect(saved().tenants.U1[LOCAL].secret).toBe('lmk-aaaa-1');

      // The next use saves it: without this a restart goes back to the secret llmux now refuses.
      disk.full = false;
      await expect(ensureTenantKey('U1')).resolves.toEqual(lease);
      expect(saved().tenants.U1[LOCAL].secret).toBe('lmk-new1-secret');
    });

    it('retireHeldTenantKey tells that case apart from a rotation that was saved', async () => {
      onPost = () => {
        disk.full = true;
      };
      await expect(retireHeldTenantKey('U1')).resolves.toBe('unsaved');
      disk.full = false;
      onPost = () => {};
      await expect(retireHeldTenantKey('U1')).resolves.toBe('rotated');
    });

    it("a first key is still handed out, marked unsaved — and only that person's", async () => {
      disk.full = true;
      await expect(ensureTenantKey('U2')).resolves.toEqual({
        secret: 'lmk-new1-secret',
        baseUrl: LOCAL,
        unsaved: true,
      });
      await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-aaaa-1', baseUrl: LOCAL });
    });
  });

  describe('a damaged file', () => {
    it.each([
      DAMAGED,
      '',
      '[]',
      'null',
      '{}',
      '{"version":2,"tenants":[]}',
    ])('(%s) gives every key back from its .bak — the last save, rotation included', async (content) => {
      await rotateTenantKey('U1');
      fs.writeFileSync(file, content);
      useTenantKeysFile(file);
      posts = [];
      await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
      expect(posts).toEqual([]);

      // A save repairs the file and leaves both copies good.
      await ensureTenantKey('U2');
      for (const f of [file, `${file}.bak`]) {
        expect(Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).tenants)).toEqual(['U1', 'U2']);
      }
    });

    it('a deleted file is recovered from its .bak too', async () => {
      await rotateTenantKey('U1');
      fs.rmSync(file);
      useTenantKeysFile(file);
      await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-new1-secret', baseUrl: LOCAL });
    });

    describe('with no .bak', () => {
      beforeEach(() => {
        fs.writeFileSync(file, DAMAGED);
        useTenantKeysFile(file);
      });

      it("nobody's key is issued or rotated, and the file is kept", async () => {
        await expect(ensureTenantKey('U1')).resolves.toBeNull();
        await expect(ensureTenantKey('U2')).resolves.toBeNull();
        await expect(rotateTenantKey('U1')).resolves.toEqual({ ok: false, reason: 'failed' });
        // Not `none`: whoever switched this person off must hear that their key still works.
        await expect(retireHeldTenantKey('U1')).resolves.toBe('failed');
        expect(posts).toEqual([]);
        expect(fs.readFileSync(file, 'utf8')).toBe(DAMAGED);
      });

      it('what only looks says it does not know, rather than that there is no key', async () => {
        await expect(storedTenantKey('U1')).rejects.toThrow(/llmux-tenant-keys\.json/);
        expect(() => describeTenantKey('U1')).toThrow(/llmux-tenant-keys\.json/);
        await expect(checkTenantKey('U1')).resolves.toBe('unknown');
        await expect(planTenantKeyRotation()).resolves.toMatchObject({ ok: false });
      });

      it("no key is listed as one the bot does not hold, or rotated as one: it may be someone's", async () => {
        await expect(listUnheldTenantKeys()).resolves.toMatchObject({ ok: false });
        await expect(rotateUnheldTenantKey('k-1')).resolves.toBe('failed');
        expect(posts).toEqual([]);
      });

      it('a repaired file is used without a restart', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        await expect(ensureTenantKey('U1')).resolves.toBeNull();
        fs.writeFileSync(file, JSON.stringify(STORE));
        vi.setSystemTime(Date.now() + 60_000);
        await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-aaaa-1', baseUrl: LOCAL });
      });
    });
  });
});
