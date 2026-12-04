import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Keys llmux holds that this soma-work does not (hand-issued keys, another bot's tenants): the one-time pass never
 * rotates them, it lists them. An admin can rotate one on the Claude Code 키 tab — the new secret goes to nobody, so
 * whoever holds the key can no longer use it. Never a key this soma-work holds (that has its own path), an admin key,
 * a revoked key, or a key llmux does not list.
 */

vi.mock('../../config', () => ({
  config: { auth: { mode: 'ccp', llmux: { baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' } } },
  LLMUX_PLACEHOLDER_API_KEY: 'llmux-local',
}));

import { resetAuthRuntimeForTests, setAuthMode, setLlmuxSettings } from '../auth-runtime';
import {
  ensureTenantKey,
  listUnheldTenantKeys,
  resetLlmuxTenantKeysForTests,
  rotateUnheldTenantKey,
} from '../llmux-tenant-keys';

const LOCAL = 'http://localhost:3456';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('keys this soma-work does not hold', () => {
  let dir: string;
  let keys: Array<Record<string, unknown>>;
  let calls: string[];
  /** When set, answers `POST /llmux/keys/rotate` (a Response, or throws); `null` from it = the fake llmux answers. */
  let rotateReply: ((id: string) => Response | Promise<Response | null> | null) | null;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-unheld-'));
    resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
    resetLlmuxTenantKeysForTests(path.join(dir, 'llmux-tenant-keys.json'));
    delete process.env.AUTH_MODE;
    setLlmuxSettings({ baseUrl: LOCAL, apiKey: 'admin-key' });
    setAuthMode('llmux');
    keys = [];
    calls = [];
    rotateReply = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const route = url.replace(LOCAL, '');
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push(`${init?.method ?? 'GET'} ${route}${body.id ? ` ${body.id}` : ''}`);
        if (route === '/llmux/keys') return json({ keys });
        if (route === '/llmux/keys/new') {
          const k = { id: 'k-held', name: body.name, key_prefix: 'lmk-held', revoked_at_ms: null };
          keys.push(k);
          return json({ ...k, key: 'lmk-held-secret' });
        }
        if (route === '/llmux/keys/rotate') {
          const replied = rotateReply ? await rotateReply(body.id) : null;
          if (replied) return replied;
          const k = keys.find((x) => x.id === body.id && x.revoked_at_ms === null);
          if (!k) return json({ error: 'not found' }, 404);
          return json({ ok: true, key: { id: k.id, name: k.name, key_prefix: 'lmk-new', key: 'lmk-new-secret' } });
        }
        return json({}, 404);
      }),
    );
    await ensureTenantKey('U1', { name: 'Ann' });
    keys.push(
      { id: 'k-hand', name: 'jamie-laptop', key_prefix: 'lmk-hand', revoked_at_ms: null },
      { id: 'k-adm', name: 'ops', kind: 'admin', key_prefix: 'lmk-adm', revoked_at_ms: null },
      { id: 'k-gone', name: 'old', key_prefix: 'lmk-gone', revoked_at_ms: 5 },
    );
    calls.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetAuthRuntimeForTests();
    resetLlmuxTenantKeysForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists the live, non-admin keys it does not hold — by id and name, no secret or prefix', async () => {
    await expect(listUnheldTenantKeys()).resolves.toEqual({ ok: true, keys: [{ id: 'k-hand', name: 'jamie-laptop' }] });
  });

  it('rotates one of them and keeps the new secret nowhere', async () => {
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('rotated');
    expect(calls).toEqual(['GET /llmux/keys', 'POST /llmux/keys/rotate k-hand']);
    expect(fs.readFileSync(path.join(dir, 'llmux-tenant-keys.json'), 'utf8')).not.toContain('lmk-new-secret');
    // When is remembered beside the store (ids and times only), and the list says so from then on.
    const record = fs.readFileSync(path.join(dir, 'llmux-unheld-key-rotations.json'), 'utf8');
    expect(record).not.toContain('lmk-');
    const listed = await listUnheldTenantKeys();
    expect(listed).toMatchObject({ ok: true, keys: [{ id: 'k-hand', name: 'jamie-laptop' }] });
    expect((listed as { keys: Array<{ rotatedAtMs?: number }> }).keys[0].rotatedAtMs).toBeGreaterThan(0);
  });

  it('refuses a key it holds, an admin key, a revoked key and a key llmux does not list — without rotating', async () => {
    for (const id of ['k-held', 'k-adm', 'k-gone', 'k-nope']) {
      await expect(rotateUnheldTenantKey(id)).resolves.toBe('refused');
    }
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('waits for an issuance in flight: a key that issuance adopts by name is held by then, so it is refused', async () => {
    keys.push({ id: 'k-u2', name: 'Bo (U2)', key_prefix: 'lmk-u2', revoked_at_ms: null });
    const issuing = ensureTenantKey('U2', { name: 'Bo' });
    const result = await rotateUnheldTenantKey('k-u2');
    await issuing;
    expect(result).toBe('refused');
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual(['POST /llmux/keys/rotate k-u2']);
  });

  it('holds back an issuance that starts while it runs, so the adopted secret is the one that survives', async () => {
    keys.push({ id: 'k-u2', name: 'Bo (U2)', key_prefix: 'lmk-u2', revoked_at_ms: null });
    const rotating = rotateUnheldTenantKey('k-u2');
    const issuing = ensureTenantKey('U2', { name: 'Bo' });
    await expect(rotating).resolves.toBe('rotated');
    await expect(issuing).resolves.not.toBeNull();
    expect(calls).toEqual([
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-u2',
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-u2',
    ]);
  });

  it('a steady stream of new issuances cannot starve it: one that starts after it waits behind it', async () => {
    keys.push(
      { id: 'k-u2', name: 'Bo (U2)', key_prefix: 'lmk-u2', revoked_at_ms: null },
      { id: 'k-u3', name: 'Cy (U3)', key_prefix: 'lmk-u3', revoked_at_ms: null },
    );
    const first = ensureTenantKey('U2', { name: 'Bo' }); // running when the admin presses
    const rotating = rotateUnheldTenantKey('k-hand');
    const later = ensureTenantKey('U3', { name: 'Cy' }); // arrives while it waits
    await Promise.all([first, rotating, later]);
    expect(calls).toEqual([
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-u2',
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-hand',
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-u3',
    ]);
  });

  it('what llmux answers to the rotation: 404 refused, an error failed, 200 rotated (secret or not), no answer unconfirmed', async () => {
    const record = path.join(dir, 'llmux-unheld-key-rotations.json');
    rotateReply = () => json({ error: 'gone' }, 404);
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('refused');
    rotateReply = () => json({ error: 'boom' }, 500);
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('failed');
    rotateReply = () => {
      throw new Error('socket hang up');
    };
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('unconfirmed');
    // None of those is recorded as a rotation.
    expect(fs.existsSync(record)).toBe(false);
    rotateReply = () => json({ ok: true });
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('rotated');
    expect(fs.existsSync(record)).toBe(true);
  });

  it('two admin rotations in a row: the second waits for the first, and an issuance arriving in between waits for the second', async () => {
    keys.push({ id: 'k-u2', name: 'Bo (U2)', key_prefix: 'lmk-u2', revoked_at_ms: null });
    const gates: Record<string, () => void> = {};
    const gated: Record<string, Promise<void>> = {};
    for (const id of ['k-hand', 'k-u2']) {
      gated[id] = new Promise<void>((resolve) => {
        gates[id] = resolve;
      });
    }
    let adminPosts = 0;
    rotateReply = async (id) => {
      // The two admin rotations are held at their POST until released; the issuance's adoption is not.
      if (adminPosts >= 2 && id === 'k-u2') return null;
      adminPosts += 1;
      await gated[id];
      return id === 'k-u2' ? null : json({ ok: true });
    };
    const a = rotateUnheldTenantKey('k-hand');
    const b = rotateUnheldTenantKey('k-u2');
    await vi.waitFor(() => expect(calls).toContain('POST /llmux/keys/rotate k-hand'));
    expect(calls).toEqual(['GET /llmux/keys', 'POST /llmux/keys/rotate k-hand']); // B waits for A
    gates['k-hand']();
    await expect(a).resolves.toBe('rotated');
    await vi.waitFor(() => expect(calls).toContain('POST /llmux/keys/rotate k-u2'));
    // A is done, B is mid-rotation: an issuance that would adopt k-u2 must wait for B, not slip in.
    const issuing = ensureTenantKey('U2', { name: 'Bo' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(4);
    gates['k-u2']();
    await expect(b).resolves.toBe('rotated');
    await expect(issuing).resolves.not.toBeNull();
    expect(calls).toEqual([
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-hand',
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-u2',
      'GET /llmux/keys',
      'POST /llmux/keys/rotate k-u2',
    ]);
  });

  it('after a refused, failed or unconfirmed rotation, an issuance for someone new still reaches llmux', async () => {
    const outcomes: Array<[string, (() => Response) | null, string]> = [
      ['k-nope', null, 'refused'],
      ['k-hand', () => json({ error: 'boom' }, 500), 'failed'],
      [
        'k-hand',
        () => {
          throw new Error('socket hang up');
        },
        'unconfirmed',
      ],
    ];
    for (const [i, [keyId, reply, outcome]] of outcomes.entries()) {
      rotateReply = reply;
      await expect(rotateUnheldTenantKey(keyId)).resolves.toBe(outcome);
      rotateReply = null;
      calls.length = 0;
      await expect(ensureTenantKey(`U9${i}`, { name: `New${i}` })).resolves.not.toBeNull();
      expect(calls).toContain('POST /llmux/keys/new');
    }
  });

  it('an unanswered rotation keeps issuance from adopting that key for a while (the POST may still land)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      keys.push({ id: 'k-u2', name: 'Bo (U2)', key_prefix: 'lmk-u2', revoked_at_ms: null });
      rotateReply = () => {
        throw new Error('socket hang up');
      };
      await expect(rotateUnheldTenantKey('k-u2')).resolves.toBe('unconfirmed');
      rotateReply = null;
      calls.length = 0;
      // Right after: no adoption of k-u2 (the dispatch falls back to the shared key).
      await expect(ensureTenantKey('U2', { name: 'Bo' })).resolves.toBeNull();
      expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
      // Later (past the quarantine and the failed-issuance pause): adopted as usual.
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      await expect(ensureTenantKey('U2', { name: 'Bo' })).resolves.not.toBeNull();
      expect(calls).toContain('POST /llmux/keys/rotate k-u2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a record whose daemon bucket is malformed is treated as damaged: the .bak is used', async () => {
    const record = path.join(dir, 'llmux-unheld-key-rotations.json');
    fs.writeFileSync(record, JSON.stringify({ version: 1, rotations: { [LOCAL]: null } }));
    fs.writeFileSync(`${record}.bak`, JSON.stringify({ version: 1, rotations: { [LOCAL]: { 'k-old': 5 } } }));
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('rotated');
    expect(JSON.parse(fs.readFileSync(record, 'utf8')).rotations[LOCAL]['k-old']).toBe(5);
  });

  it('a missing record with a readable .bak is recovered, not started over', async () => {
    const record = path.join(dir, 'llmux-unheld-key-rotations.json');
    fs.writeFileSync(`${record}.bak`, JSON.stringify({ version: 1, rotations: { [LOCAL]: { 'k-old': 9 } } }));
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('rotated');
    expect(JSON.parse(fs.readFileSync(record, 'utf8')).rotations[LOCAL]['k-old']).toBe(9);
  });

  it('an unreadable record is not written over (its history would be lost); a readable .bak is used instead', async () => {
    const record = path.join(dir, 'llmux-unheld-key-rotations.json');
    fs.writeFileSync(record, '{ not json');
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('rotated');
    expect(fs.readFileSync(record, 'utf8')).toBe('{ not json');

    fs.writeFileSync(`${record}.bak`, JSON.stringify({ version: 1, rotations: { [LOCAL]: { 'k-old': 7 } } }));
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('rotated');
    const saved = JSON.parse(fs.readFileSync(record, 'utf8'));
    expect(saved.rotations[LOCAL]['k-old']).toBe(7);
    expect(saved.rotations[LOCAL]['k-hand']).toBeGreaterThan(0);
  });

  it('llmux unreachable or refusing: failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    await expect(rotateUnheldTenantKey('k-hand')).resolves.toBe('failed');
    await expect(listUnheldTenantKeys()).resolves.toMatchObject({ ok: false });
  });
});
