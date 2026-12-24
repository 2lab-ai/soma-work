import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 2026-12-03 one-time pass: rotate every person's llmux key once, after `key` stopped handing keys out by default.
 * The keys people already took to their own machines die; soma-work stores the new secrets (nobody is sent one), so
 * each person's soma-work work keeps its own key and per-person metering. Keys llmux holds that are not this
 * soma-work's users' (another soma-work's tenants, hand-issued keys, admin keys) are left alone and listed.
 */

vi.mock('../../config', () => ({
  config: {
    auth: {
      llmux: { baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' },
    },
  },
  LLMUX_PLACEHOLDER_API_KEY: 'llmux-local',
}));

import { resetAuthRuntimeForTests, setLlmuxSettings } from '../../auth/auth-runtime';
import {
  describeTenantKey,
  ensureTenantKey,
  resetLlmuxTenantKeysForTests,
  rotateTenantKey,
} from '../../auth/llmux-tenant-keys';
import {
  ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER,
  readLlmuxTenantKeysRotationMarker,
  rotateLlmuxTenantKeysOnce,
} from '../rotate-llmux-tenant-keys-once';

const LOCAL = 'http://localhost:3456';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

interface FakeKey {
  id: string;
  name: string;
  kind?: string;
  key_prefix: string;
  revoked_at_ms: number | null;
  secret: string;
}

/** A small llmux: list, create, rotate — enough for issuance and rotation. */
function fakeLlmux(keys: FakeKey[]) {
  let n = 0;
  const calls: string[] = [];
  const failRotate = new Set<string>();
  let down = false;
  /** `GET /llmux/keys/usage` rows (`null`: a llmux without the usage view — 404). */
  let usage: Array<{ tenant: string; name?: string; email?: string; requests: unknown }> | null = null;
  /** key id → `retired_secret` on `GET /llmux/keys` (requests that presented its pre-rotation secret). */
  const retired: Record<string, unknown> = {};
  /** The usage read fails at the network (llmux answered the plan, then went away). */
  let usageThrows = false;
  const handler = async (url: string, init?: RequestInit) => {
    const route = url.replace(LOCAL, '');
    calls.push(`${init?.method ?? 'GET'} ${route}`);
    if (down) throw new Error('connect ECONNREFUSED');
    if (route === '/llmux/keys') {
      if (usage) {
        // With the usage view on, the list is slow too, so a caller that does not wait for both would rotate first.
        await new Promise((resolve) => setTimeout(resolve, 30));
        calls.push('answered keys');
      }
      return json({
        keys: keys.map(({ secret: _s, ...k }) => (retired[k.id] ? { ...k, retired_secret: retired[k.id] } : k)),
      });
    }
    if (route.startsWith('/llmux/keys/usage')) {
      if (usageThrows) throw new Error('socket hang up');
      if (!usage) return json({ error: 'unknown route' }, 404);
      // Slower than the list, so a caller that does not wait for it would rotate first.
      await new Promise((resolve) => setTimeout(resolve, 20));
      calls.push('answered usage');
      return json({ window: '24h', from_ms: 1, to_ms: 2, tenants: usage });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (route === '/llmux/keys/new') {
      n += 1;
      const secret = `lmk-new${n}-secret`;
      const key = { id: `k-new${n}`, name: body.name, key_prefix: secret.slice(0, 8), revoked_at_ms: null, secret };
      keys.push(key);
      return json({ ...key, key: secret });
    }
    if (route === '/llmux/keys/rotate') {
      const key = keys.find((k) => k.id === body.id && k.revoked_at_ms === null);
      if (!key) return json({ error: 'not found' }, 404);
      if (failRotate.has(key.id)) return json({ error: 'boom' }, 500);
      n += 1;
      key.secret = `lmk-rot${n}-secret`;
      key.key_prefix = key.secret.slice(0, 8);
      return json({
        ok: true,
        key: { id: key.id, name: key.name, key_prefix: key.key_prefix, revoked_at_ms: null, key: key.secret },
      });
    }
    return json({ error: 'unknown route' }, 404);
  };
  return {
    keys,
    calls,
    failRotate,
    retired,
    setDown: (v: boolean) => {
      down = v;
    },
    setUsage: (rows: typeof usage) => {
      usage = rows;
    },
    setUsageThrows: (v: boolean) => {
      usageThrows = v;
    },
    handler,
  };
}

describe('rotateLlmuxTenantKeysOnce', () => {
  let dir: string;
  let llmux: ReturnType<typeof fakeLlmux>;
  const known = ['U1', 'U2', 'U3'];
  let results: Array<[string, string]>;
  const params = () => ({
    dataDir: dir,
    profileOf: (id: string) => ({ name: `${id} name` }),
    onResult: (id: string, result: string) => {
      results.push([id, result]);
    },
    now: () => new Date('2026-12-03T10:01:00Z'),
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-llmux-once-'));
    resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
    resetLlmuxTenantKeysForTests(path.join(dir, 'llmux-tenant-keys.json'));
    setLlmuxSettings({ baseUrl: LOCAL, apiKey: 'admin-key' });
    llmux = fakeLlmux([]);
    results = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => llmux.handler(url, init)),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetAuthRuntimeForTests();
    resetLlmuxTenantKeysForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rotates every key it holds in place (same llmux id, new secret stored) and leaves every other llmux key alone, listed', async () => {
    // U1 and U2 got their keys through soma-work (and may have taken them home with `key`).
    const u1 = await ensureTenantKey('U1', { name: 'Ann' });
    const u2 = await ensureTenantKey('U2', { name: 'Bob' });
    expect(u1?.secret).toBe('lmk-new1-secret');
    // llmux also holds: a known user's key this store does not hold (it may be another soma-work's on a shared llmux),
    // a revoked key, an admin key, another soma-work's tenant, a hand-issued key.
    llmux.keys.push(
      { id: 'k-u3', name: 'Cid (U3)', key_prefix: 'lmk-u3', revoked_at_ms: null, secret: 'lmk-u3-old' },
      { id: 'k-gone', name: 'Old (U1)', key_prefix: 'lmk-gone', revoked_at_ms: 5, secret: 'lmk-gone' },
      { id: 'k-adm', name: 'ops (U2)', kind: 'admin', key_prefix: 'lmk-adm', revoked_at_ms: null, secret: 'lmk-adm' },
      { id: 'k-other', name: 'Dee (U9OTHER)', key_prefix: 'lmk-oth', revoked_at_ms: null, secret: 'lmk-oth' },
      { id: 'k-hand', name: 'jamie-laptop', key_prefix: 'lmk-hand', revoked_at_ms: null, secret: 'lmk-hand' },
    );
    llmux.calls.length = 0;

    const result = await rotateLlmuxTenantKeysOnce(params());

    expect(result.outcome).toBe('done');
    expect(result.rotated).toEqual(['U1', 'U2']);
    expect(result.failed).toEqual([]);
    expect(result.untouched).toEqual([
      { id: 'k-u3', name: 'Cid (U3)' },
      { id: 'k-other', name: 'Dee (U9OTHER)' },
      { id: 'k-hand', name: 'jamie-laptop' },
    ]);
    expect(results).toEqual([
      ['U1', 'rotated'],
      ['U2', 'rotated'],
    ]);
    // Same ids — usage history continues — and the old secrets are gone from llmux.
    expect(describeTenantKey('U1')).toMatchObject({ id: 'k-new1', rotatedAtMs: expect.any(Number) });
    expect(describeTenantKey('U3')).toBeNull();
    const secretOf = (id: string) => llmux.keys.find((k) => k.id === id)?.secret;
    expect(secretOf('k-new1')).not.toBe(u1?.secret);
    expect(secretOf('k-new2')).not.toBe(u2?.secret);
    // Nothing else was touched; nothing was created.
    expect(secretOf('k-u3')).toBe('lmk-u3-old');
    expect(secretOf('k-adm')).toBe('lmk-adm');
    expect(secretOf('k-other')).toBe('lmk-oth');
    expect(secretOf('k-hand')).toBe('lmk-hand');
    expect(llmux.calls.filter((c) => c.endsWith('/llmux/keys/new'))).toEqual([]);
    // The dispatch path now serves the new secrets.
    expect((await ensureTenantKey('U1'))?.secret).toBe(secretOf('k-new1'));

    // The marker says what happened — no secret in it — and a second boot does nothing.
    const marker = readLlmuxTenantKeysRotationMarker(dir);
    expect(marker).toMatchObject({ done: true, runs: 1, rotated: ['U1', 'U2'], at: '2026-12-03T10:01:00.000Z' });
    expect(fs.readFileSync(path.join(dir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), 'utf8')).not.toContain('lmk-');
    llmux.calls.length = 0;
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('marker-present');
    expect(llmux.calls).toEqual([]);
  });

  it('a rotation the bot could not save does not count as done: the next boot rotates that key again', async () => {
    const file = path.join(dir, 'llmux-tenant-keys.json');
    await ensureTenantKey('U1', { name: 'Ann' });
    const onDisk = fs.readFileSync(file, 'utf8');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        // Nothing can be renamed over a folder: from here on the bot cannot save its keys.
        if (url.endsWith('/rotate')) {
          fs.rmSync(file);
          fs.mkdirSync(file);
        }
        return llmux.handler(url, init);
      }),
    );
    const first = await rotateLlmuxTenantKeysOnce(params());
    expect(first).toMatchObject({ outcome: 'partial', rotated: [], failed: ['U1'] });

    // The restart finds the key file as it last was, with the secret llmux now refuses.
    fs.rmdirSync(file);
    fs.writeFileSync(file, onDisk);
    resetLlmuxTenantKeysForTests(file);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => llmux.handler(url, init)),
    );
    await expect(rotateLlmuxTenantKeysOnce(params())).resolves.toMatchObject({ outcome: 'done', rotated: ['U1'] });
    expect(fs.readFileSync(file, 'utf8')).toContain(llmux.keys[0].secret);
  });

  it('a key file that cannot be read: nothing is rotated and no marker is written, so the next boot tries again', async () => {
    const file = path.join(dir, 'llmux-tenant-keys.json');
    fs.writeFileSync(file, '{"version":2,"tenants":{"U1"');
    resetLlmuxTenantKeysForTests(file);
    const result = await rotateLlmuxTenantKeysOnce(params());
    expect(result).toMatchObject({ outcome: 'llmux-unreachable', rotated: [] });
    expect(result.reason).toContain('llmux-tenant-keys.json');
    expect(llmux.calls).toEqual([]);
    expect(readLlmuxTenantKeysRotationMarker(dir)).toBeNull();
  });

  it('round 2: a host that finished round 1 — when the key was still in the agent env (#1581) — rotates everyone once more', async () => {
    // Round 1 ran on some hosts before #1592 took the key out of the sessions' env: a key it rotated could have been
    // printed from a session. Round 2 (its own marker) kills those; the round-1 marker stays as history.
    const u1 = await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    const round1 = path.join(dir, '.llmux-tenant-keys-rotate-once-2026-12-03.json');
    const round1Text = JSON.stringify({
      version: 1,
      done: true,
      runs: 1,
      at: '2026-12-03T04:40:40.117Z',
      rotated: ['U1', 'U2'],
      revoked: [],
      failed: [],
      untouched: [],
    });
    fs.writeFileSync(round1, round1Text);
    expect(ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER).not.toBe(path.basename(round1));

    const result = await rotateLlmuxTenantKeysOnce(params());

    expect(result.outcome).toBe('done');
    expect(result.rotated).toEqual(['U1', 'U2']);
    expect((await ensureTenantKey('U1'))?.secret).not.toBe(u1?.secret);
    expect(fs.readFileSync(round1, 'utf8')).toBe(round1Text);
    expect(readLlmuxTenantKeysRotationMarker(dir)).toMatchObject({ done: true, runs: 1, rotated: ['U1', 'U2'] });
    // And only once.
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('marker-present');
  });

  it('records, just before it rotates, how the held keys were used in the last 24h and how often an old secret came back — counts only', async () => {
    // Evidence a host nobody may log into can show in its public deploy log: each person's work kept going through
    // their own key (per-person metering), and whether anyone still presented a secret an earlier rotation replaced.
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    await ensureTenantKey('U3', { name: 'Cy' });
    llmux.keys.push({ id: 'k-other', name: 'Other bot', key_prefix: 'lmk-oth', revoked_at_ms: null, secret: 'x' });
    llmux.setUsage([
      { tenant: 'k-new1', name: 'Ann', email: 'ann@example.com', requests: 40 },
      { tenant: 'k-new2', name: 'Bob', requests: 2 },
      { tenant: 'k-new3', name: 'Cy', requests: 0 },
      // Not this soma-work's keys: another bot's tenant, keyless loopback.
      { tenant: 'k-other', name: 'Other bot', requests: 500 },
      { tenant: 'local', name: 'local', requests: 7 },
    ]);
    llmux.retired['k-new1'] = { requests: 3, last_ms: 1 };
    llmux.retired['k-other'] = { requests: 9, last_ms: 1 };
    llmux.calls.length = 0;

    const result = await rotateLlmuxTenantKeysOnce(params());

    expect(result.outcome).toBe('done');
    const usage = readLlmuxTenantKeysRotationMarker(dir)?.usageBefore;
    expect(usage).toEqual({ window: '24h', heldKeys: 3, keysWithRequests: 2, requests: 42, retiredSecretRequests: 3 });
    expect(llmux.calls).toContain('GET /llmux/keys/usage?window=24h');
    // Both reads answered before the first rotation: the counts are the use of the keys the pass replaces.
    const firstRotate = llmux.calls.findIndex((c) => c.startsWith('POST /llmux/keys/rotate'));
    expect(llmux.calls.indexOf('answered usage')).toBeGreaterThanOrEqual(0);
    expect(llmux.calls.indexOf('answered usage')).toBeLessThan(firstRotate);
    expect(llmux.calls.filter((c, i) => c === 'GET /llmux/keys' && i < firstRotate)).toHaveLength(2);
    expect(llmux.calls.filter((c, i) => c === 'answered keys' && i < firstRotate)).toHaveLength(2);
    expect(JSON.stringify(usage)).not.toMatch(/Ann|Bob|Cy|example|k-new|k-other|local/);
  });

  it('a llmux without the usage view still gets every key rotated; the marker says the use is unknown (null)', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });

    const result = await rotateLlmuxTenantKeysOnce(params());

    expect(result.outcome).toBe('done');
    expect(result.rotated).toEqual(['U1']);
    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toBeNull();
  });

  it('a count llmux sends in the wrong shape is unknown, not zero: the whole snapshot is null', async () => {
    // A zero would claim "nobody used a replaced secret" (or "nobody used their key") when the count was unreadable.
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    const cases: Array<() => void> = [
      () => {
        llmux.setUsage([{ tenant: 'k-new1', requests: 4 }]);
        llmux.retired['k-new1'] = { requests: '3', last_ms: 1 };
      },
      () => {
        llmux.setUsage([{ tenant: 'k-new1', requests: 4 }]);
        llmux.retired['k-new1'] = 'many';
      },
      () => {
        llmux.setUsage([{ tenant: 'k-new1', requests: -1 }]);
      },
      () => {
        llmux.setUsage([{ tenant: 'k-new2', requests: 2.5 }]);
      },
      () => {
        llmux.setUsage([{ tenant: 'k-new2' as string, requests: undefined }]);
      },
      () => {
        // A row that names no tenant could be a held key's.
        llmux.setUsage([
          { tenant: 'k-new1', requests: 4 },
          { tenant: 42 as unknown as string, requests: 9 },
        ]);
      },
      () => {
        // A key-list row without an id could be a held key's, with replaced-secret requests on it.
        llmux.setUsage([{ tenant: 'k-new1', requests: 4 }]);
        llmux.keys.push({ id: '', name: 'Ann', key_prefix: 'lmk-x', revoked_at_ms: null, secret: 'x' });
        llmux.retired[''] = { requests: 5, last_ms: 1 };
      },
    ];
    const keysBefore = llmux.keys.length;
    for (const arrange of cases) {
      fs.rmSync(path.join(dir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), { force: true });
      for (const id of Object.keys(llmux.retired)) delete llmux.retired[id];
      llmux.keys.length = keysBefore;
      arrange();
      expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('done');
      expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toBeNull();
    }
    // Rows of keys this soma-work does not hold are not read at all — their shape does not matter.
    fs.rmSync(path.join(dir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), { force: true });
    for (const id of Object.keys(llmux.retired)) delete llmux.retired[id];
    llmux.keys.length = keysBefore;
    llmux.setUsage([
      { tenant: 'k-new1', requests: 4 },
      { tenant: 'k-other', requests: 'lots' },
    ]);
    await rotateLlmuxTenantKeysOnce(params());
    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toMatchObject({
      requests: 4,
      retiredSecretRequests: 0,
    });
  });

  it('a usage read that fails after the plan succeeded still rotates everyone; the use is unknown (null)', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    llmux.setUsageThrows(true);

    const result = await rotateLlmuxTenantKeysOnce(params());

    expect(result.outcome).toBe('done');
    expect(result.rotated).toEqual(['U1', 'U2']);
    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toBeNull();
  });

  it('two usage rows for one held key count that key once', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    llmux.setUsage([
      { tenant: 'k-new1', requests: 3 },
      { tenant: 'k-new1', requests: 2 },
    ]);

    await rotateLlmuxTenantKeysOnce(params());

    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toMatchObject({
      heldKeys: 2,
      keysWithRequests: 1,
      requests: 5,
    });
  });

  it('a later boot after an unavailable first snapshot keeps it unknown (null) and does not read the use again', async () => {
    // The use read on a retry would include the first run's rotations — not the use before the pass began.
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    llmux.failRotate.add('k-new2');
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('partial');
    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toBeNull();

    llmux.failRotate.clear();
    llmux.setUsage([{ tenant: 'k-new1', requests: 900 }]);
    llmux.calls.length = 0;
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('done');

    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toBeNull();
    expect(llmux.calls.filter((c) => c.startsWith('GET /llmux/keys/usage'))).toEqual([]);
  });

  it('a later boot that retries a refused key keeps the first boot’s count — the use before the pass began', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    llmux.setUsage([{ tenant: 'k-new1', requests: 5 }]);
    llmux.failRotate.add('k-new2');
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('partial');
    const first = readLlmuxTenantKeysRotationMarker(dir)?.usageBefore;
    expect(first).toMatchObject({ keysWithRequests: 1, requests: 5 });

    llmux.failRotate.clear();
    llmux.setUsage([
      { tenant: 'k-new1', requests: 900 },
      { tenant: 'k-new2', requests: 900 },
    ]);
    llmux.calls.length = 0;
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('done');

    expect(readLlmuxTenantKeysRotationMarker(dir)?.usageBefore).toEqual(first);
    expect(llmux.calls.filter((c) => c.startsWith('GET /llmux/keys/usage'))).toEqual([]);
  });

  it('llmux unreachable: nothing rotated, no marker — the next boot tries again', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    llmux.setDown(true);
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('llmux-unreachable');
    expect(readLlmuxTenantKeysRotationMarker(dir)).toBeNull();
  });

  it('a failed rotation keeps the old key; the next boot retries only what failed, and gives up after three boots', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    llmux.failRotate.add('k-new2');

    const first = await rotateLlmuxTenantKeysOnce(params());
    expect(first).toMatchObject({ outcome: 'partial', rotated: ['U1'], failed: ['U2'] });
    expect(readLlmuxTenantKeysRotationMarker(dir)).toMatchObject({
      done: false,
      runs: 1,
      rotated: ['U1'],
      failed: ['U2'],
    });

    llmux.calls.length = 0;
    const second = await rotateLlmuxTenantKeysOnce(params());
    expect(second.outcome).toBe('partial');
    // U1 is not rotated again.
    expect(llmux.calls.filter((c) => c.startsWith('POST /llmux/keys/rotate'))).toHaveLength(1);

    const third = await rotateLlmuxTenantKeysOnce(params());
    expect(third.outcome).toBe('gave-up');
    expect(readLlmuxTenantKeysRotationMarker(dir)).toMatchObject({
      done: true,
      runs: 3,
      rotated: ['U1'],
      failed: ['U2'],
    });
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('marker-present');

    llmux.failRotate.clear();
  });

  it('a key an admin revoked stays revoked and counts as handled', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    const k = llmux.keys.find((x) => x.id === 'k-new1');
    if (k) k.revoked_at_ms = 7;
    const result = await rotateLlmuxTenantKeysOnce(params());
    expect(result).toMatchObject({ outcome: 'done', rotated: [], revoked: ['U1'], failed: [] });
  });

  it('stops after three failures in a row (llmux went away mid-pass) so boot is not held up', async () => {
    for (const u of known) await ensureTenantKey(u, { name: u });
    const extra = ['U4', 'U5'];
    for (const u of extra) await ensureTenantKey(u, { name: u });
    for (const k of llmux.keys) llmux.failRotate.add(k.id);
    llmux.calls.length = 0;
    const result = await rotateLlmuxTenantKeysOnce(params());
    expect(result.outcome).toBe('partial');
    expect(llmux.calls.filter((c) => c.startsWith('POST /llmux/keys/rotate'))).toHaveLength(3);
    expect(result.failed).toEqual(['U1', 'U2', 'U3', 'U4', 'U5']);
    // Only the three it tried are reported as failed to the caller; the rest were never tried.
    expect(results).toEqual([
      ['U1', 'failed'],
      ['U2', 'failed'],
      ['U3', 'failed'],
    ]);
    // A pass cut short never closes the pass: people never tried must not be written off.
    await rotateLlmuxTenantKeysOnce(params());
    const third = await rotateLlmuxTenantKeysOnce(params());
    expect(third.outcome).toBe('partial');
    expect(readLlmuxTenantKeysRotationMarker(dir)).toMatchObject({ done: false, runs: 3 });
  });

  it('an unreadable marker skips the pass instead of rotating everyone again', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    fs.writeFileSync(path.join(dir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), '{ not json');
    llmux.calls.length = 0;
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('marker-unreadable');
    expect(llmux.calls).toEqual([]);
    fs.writeFileSync(path.join(dir, ROTATE_LLMUX_TENANT_KEYS_ONCE_MARKER), JSON.stringify({ version: 2, done: false }));
    expect((await rotateLlmuxTenantKeysOnce(params())).outcome).toBe('marker-unreadable');
    expect(llmux.calls).toEqual([]);
  });
  it('people never tried go first: three who keep failing do not block the rest at every boot', async () => {
    for (const u of ['U1', 'U2', 'U3', 'U4', 'U5']) await ensureTenantKey(u, { name: u });
    // U1–U3 always fail; U4, U5 would succeed but sit behind them.
    for (const id of ['k-new1', 'k-new2', 'k-new3']) llmux.failRotate.add(id);
    const first = await rotateLlmuxTenantKeysOnce(params());
    expect(first).toMatchObject({ outcome: 'partial', rotated: [] });
    const second = await rotateLlmuxTenantKeysOnce(params());
    expect(second.rotated).toEqual(['U4', 'U5']);
  });

  it('the retry budget is per person: a pass cut short does not use up the attempts of people it never tried', async () => {
    for (const u of ['U1', 'U2', 'U3', 'U4']) await ensureTenantKey(u, { name: u });
    for (const id of ['k-new1', 'k-new2', 'k-new3', 'k-new4']) llmux.failRotate.add(id);
    // Boot 1: U1–U3 fail, U4 never tried. Boots 2 and 3: U4 first (untried), then the cut-short again.
    await rotateLlmuxTenantKeysOnce(params());
    await rotateLlmuxTenantKeysOnce(params());
    await rotateLlmuxTenantKeysOnce(params());
    const marker = readLlmuxTenantKeysRotationMarker(dir);
    // U4 was tried twice — not three times — so the pass is not closed for it.
    expect(marker?.attempts?.U4).toBe(2);
    expect(marker?.done).toBe(false);
    llmux.failRotate.delete('k-new4');
    const fourth = await rotateLlmuxTenantKeysOnce(params());
    expect(fourth.rotated).toContain('U4');
  });

  it('only keys held for the current llmux address are rotated; a key held for another address is left as it is', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    const other = 'http://10.9.9.9:3456';
    setLlmuxSettings({ baseUrl: other, apiKey: 'admin-key' });
    // Nothing held at the other address yet; switch back and rotate at the original one.
    setLlmuxSettings({ baseUrl: LOCAL, apiKey: 'admin-key' });
    const store = JSON.parse(fs.readFileSync(path.join(dir, 'llmux-tenant-keys.json'), 'utf8'));
    store.tenants.U2 = {
      [other]: {
        id: 'k-elsewhere',
        secret: 'lmk-elsewhere',
        keyPrefix: 'lmk-else',
        name: 'U2',
        baseUrl: other,
        issuedAtMs: 1,
      },
    };
    fs.writeFileSync(path.join(dir, 'llmux-tenant-keys.json'), JSON.stringify(store));
    resetLlmuxTenantKeysForTests(path.join(dir, 'llmux-tenant-keys.json'));
    llmux.calls.length = 0;
    const result = await rotateLlmuxTenantKeysOnce(params());
    expect(result.rotated).toEqual(['U1']);
    expect(llmux.calls.filter((c) => c.startsWith('POST /llmux/keys/rotate'))).toHaveLength(1);
  });
  it('a key rotated by hand since the last pass (다시 교체, `key rotate`) counts as done — the next boot does not kill it', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    llmux.failRotate.add('k-new2');
    const clock = { t: Date.parse('2026-12-03T10:01:00Z') };
    const at = () => new Date(clock.t);
    expect((await rotateLlmuxTenantKeysOnce({ ...params(), now: at })).failed).toEqual(['U2']);
    // An admin retries by hand later; it works this time and soma-work stores the new secret.
    llmux.failRotate.delete('k-new2');
    vi.setSystemTime(new Date(clock.t + 60_000));
    expect((await rotateTenantKey('U2', { name: 'Bob' })).ok).toBe(true);
    vi.useRealTimers();
    const handSecret = llmux.keys.find((k) => k.id === 'k-new2')?.secret;
    llmux.calls.length = 0;
    const next = await rotateLlmuxTenantKeysOnce({ ...params(), now: () => new Date(clock.t + 120_000) });
    expect(next).toMatchObject({ outcome: 'done', rotated: ['U1', 'U2'] });
    expect(llmux.calls.filter((c) => c.startsWith('POST /llmux/keys/rotate'))).toEqual([]);
    expect(llmux.keys.find((k) => k.id === 'k-new2')?.secret).toBe(handSecret);
  });

  it('progress is saved after each person, so a crash mid-pass does not rotate the done ones again', async () => {
    await ensureTenantKey('U1', { name: 'Ann' });
    await ensureTenantKey('U2', { name: 'Bob' });
    let seenMidPass: string[] | undefined;
    await rotateLlmuxTenantKeysOnce({
      ...params(),
      onResult: (userId: string) => {
        if (userId === 'U2') seenMidPass = readLlmuxTenantKeysRotationMarker(dir)?.rotated;
      },
    });
    // When U2's result arrives, U1's rotation is already on disk.
    expect(seenMidPass).toContain('U1');
  });
});
