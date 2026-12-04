/**
 * The main side's HTTP surface for remote nodes (#1529), on a real listening server:
 *
 *   GET    /agent/install.sh          the installer, with this host's public URL and the agent bundle's sha256 in it
 *   GET    /agent/bundle/<sha>.mjs    the agent bundle, only under its own hash
 *   POST   /api/agent/register        one-time token → {nodeId}; the owner is the token's owner
 *   GET    /api/remote-nodes          my nodes (an admin in admin mode: everyone's)
 *   DELETE /api/remote-nodes/:id      owner or admin mode, CSRF
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { REMOTE_NODE_AUDIT_FILE } from '../audit';
import { REGISTRATION_TOKEN_TTL_MS } from '../registration-tokens';

let dataDir: string;
let bundlePath: string;
let bundleSha: string;
let main: RoutesServer;
let now: number;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-routes-'));
  bundlePath = path.join(dataDir, 'bundle', 'soma-agent.mjs');
  fs.mkdirSync(path.dirname(bundlePath));
  fs.writeFileSync(bundlePath, '#!/usr/bin/env node\nconsole.log("soma-agent test bundle");\n');
  bundleSha = createHash('sha256').update(fs.readFileSync(bundlePath)).digest('hex');
  now = Date.now();
  main = await startRoutesServer({
    dataDir,
    bundlePath,
    now: () => now,
    registerRateLimit: { max: 20, windowMs: 60_000 },
  });
}, 60_000);

afterEach(async () => {
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// biome-ignore lint/suspicious/noExplicitAny: response bodies, read structurally by the assertions.
type Json = any;

function machine(overrides: Record<string, unknown> = {}) {
  return {
    publicKey: generateNodeKeyPair().publicKey,
    name: 'alice-mbp',
    os: 'darwin',
    arch: 'arm64',
    cores: 12,
    memBytes: 34_359_738_368,
    workRoot: '/Users/alice/soma-work',
    ...overrides,
  };
}

async function register(body: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${main.url}/api/agent/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function tokenFor(owner: string): string {
  const issued = main.services.tokens.issue(owner);
  if (!issued.ok) throw new Error('rate limited');
  return issued.token;
}

async function api(
  method: string,
  url: string,
  as: { user?: string; admin?: boolean; mode?: boolean; csrf?: boolean; bearer?: boolean } = {},
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = {};
  if (as.user) headers['x-test-user'] = as.user;
  if (as.admin) headers['x-test-admin'] = 'yes';
  if (as.mode) headers['x-admin-mode'] = 'on';
  if (as.csrf) headers['x-csrf-token'] = 'good';
  if (as.bearer) headers['x-test-bearer'] = 'yes';
  const res = await fetch(`${main.url}${url}`, { method, headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function auditLines(): Array<Record<string, string>> {
  const file = path.join(dataDir, REMOTE_NODE_AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('install script and bundle', () => {
  it('serves install.sh with the public URL and the bundle hash baked in, not cached', async () => {
    const res = await fetch(`${main.url}/agent/install.sh`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/x-shellscript|text\/plain/);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const text = await res.text();
    expect(text.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(text).toContain('set -euo pipefail');
    expect(text).toContain(`'${main.url}'`);
    expect(text).toContain(bundleSha);
    // #1610: root rights only through `sudo -n` or the one password prompt read from the terminal.
    for (const [, flag, fromTty] of text.matchAll(/\bsudo (-\S+)( <"\$tty")?/g))
      expect(flag === '-n' || (flag === '-v' && fromTty !== undefined)).toBe(true);
  });

  it('serves the bundle only under its own sha256', async () => {
    const ok = await fetch(`${main.url}/agent/bundle/${bundleSha}.mjs`);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).equals(fs.readFileSync(bundlePath))).toBe(true);
    for (const wrong of [`${'0'.repeat(64)}.mjs`, `${bundleSha}.js`, bundleSha, '..%2F..%2Fetc%2Fpasswd']) {
      expect((await fetch(`${main.url}/agent/bundle/${wrong}`)).status, wrong).toBe(404);
    }
  });

  it('a rebuilt bundle is served under its new hash and install.sh follows it', async () => {
    fs.writeFileSync(bundlePath, '#!/usr/bin/env node\nconsole.log("rebuilt");\n');
    const sha = createHash('sha256').update(fs.readFileSync(bundlePath)).digest('hex');
    expect(await (await fetch(`${main.url}/agent/install.sh`)).text()).toContain(sha);
    expect((await fetch(`${main.url}/agent/bundle/${sha}.mjs`)).status).toBe(200);
    expect((await fetch(`${main.url}/agent/bundle/${bundleSha}.mjs`)).status).toBe(404);
  });

  it('no bundle on this host: install.sh answers 503 instead of a script that cannot work', async () => {
    fs.rmSync(bundlePath);
    expect((await fetch(`${main.url}/agent/install.sh`)).status).toBe(503);
  });
});

describe('POST /api/agent/register', () => {
  it('registers with a token: the node id, the row with the token owner, the token spent, an audit line', async () => {
    const token = tokenFor('U_ALICE');
    const body = machine();
    const res = await register({ token, ...body });
    expect(res.status).toBe(200);
    expect(res.body.nodeId).toMatch(/^node_[0-9a-f]{16}$/);
    const node = main.services.registry.get(res.body.nodeId);
    expect(node).toMatchObject({ owner: 'U_ALICE', kind: 'personal', ...body });

    const again = await register({ token, ...machine() });
    expect(again.status).toBe(401);
    expect(main.services.registry.list()).toHaveLength(1);

    const lines = auditLines();
    expect(lines.find((l) => l.action === 'node.register')).toMatchObject({
      actor: 'U_ALICE',
      nodeId: res.body.nodeId,
      name: 'alice-mbp',
    });
    const text = fs.readFileSync(path.join(dataDir, REMOTE_NODE_AUDIT_FILE), 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain(body.publicKey);
  });

  it('a node registered with someone else’s token belongs to the token’s owner', async () => {
    const res = await register({ token: tokenFor('U_ALICE'), ...machine({ name: 'bobs-laptop' }) });
    expect(res.status).toBe(200);
    expect(main.services.registry.get(res.body.nodeId)?.owner).toBe('U_ALICE');
    expect((await api('GET', '/api/remote-nodes', { user: 'U_BOB' })).body.nodes).toEqual([]);
    expect((await api('GET', '/api/remote-nodes', { user: 'U_ALICE' })).body.nodes).toHaveLength(1);
  });

  it('racing registrations with one token: exactly one node', async () => {
    const token = tokenFor('U_ALICE');
    const results = await Promise.all(Array.from({ length: 6 }, () => register({ token, ...machine() })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(5);
    expect(main.services.registry.list()).toHaveLength(1);
  });

  it('an expired token is refused and the refusal is audited without the token', async () => {
    const token = tokenFor('U_ALICE');
    now += REGISTRATION_TOKEN_TTL_MS + 1;
    const res = await register({ token, ...machine() });
    expect(res.status).toBe(401);
    expect(main.services.registry.list()).toEqual([]);
    const refused = auditLines().find((l) => l.action === 'register.refused');
    expect(refused).toMatchObject({ reason: 'expired' });
    expect(JSON.stringify(auditLines())).not.toContain(token);
  });

  it('a malformed body is refused before the token is spent', async () => {
    const token = tokenFor('U_ALICE');
    for (const bad of [
      { token, ...machine({ publicKey: 'not-a-key' }) },
      { token, ...machine({ name: '' }) },
      { token, ...machine({ name: 'a\nb' }) },
      { token, ...machine({ cores: -1 }) },
      { token, ...machine({ os: 'Darwin OS' }) },
      { token, ...machine({ workRoot: 'relative/path' }) },
      { ...machine() },
      'just a string',
    ]) {
      expect((await register(bad)).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    }
    expect((await register({ token, ...machine() })).status).toBe(200);
  });

  it('too many attempts from one address are refused (429)', async () => {
    await main.close();
    main = await startRoutesServer({ dataDir, bundlePath, registerRateLimit: { max: 3, windowMs: 60_000 } });
    for (let i = 0; i < 3; i += 1) expect((await register({ token: `swreg_bad${i}`, ...machine() })).status).toBe(401);
    const limited = await register({ token: tokenFor('U_ALICE'), ...machine() });
    expect(limited.status).toBe(429);
    expect(main.services.registry.list()).toEqual([]);
  });
});

describe('the node list and delete', () => {
  async function nodeOf(owner: string, name: string): Promise<string> {
    const res = await register({ token: tokenFor(owner), ...machine({ name }) });
    expect(res.status).toBe(200);
    return res.body.nodeId;
  }

  it('a person sees their own nodes; an admin sees everyone’s only in admin mode', async () => {
    const a = await nodeOf('U_ALICE', 'alice-mbp');
    const b = await nodeOf('U_BOB', 'bob-mini');
    const alice = await api('GET', '/api/remote-nodes', { user: 'U_ALICE' });
    expect(alice.status).toBe(200);
    expect(alice.body.nodes.map((n: Json) => n.id)).toEqual([a]);
    expect(alice.body.nodes[0]).toMatchObject({
      id: a,
      owner: 'U_ALICE',
      name: 'alice-mbp',
      os: 'darwin',
      arch: 'arm64',
      cores: 12,
      memBytes: 34_359_738_368,
      workRoot: '/Users/alice/soma-work',
      online: false,
      lastSeen: null,
    });
    expect(alice.body.nodes[0].publicKey).toBeUndefined();
    expect(alice.body.all).toBe(false);

    const adminNoMode = await api('GET', '/api/remote-nodes', { user: 'U_ADMIN', admin: true });
    expect(adminNoMode.body.nodes).toEqual([]);
    const adminMode = await api('GET', '/api/remote-nodes', { user: 'U_ADMIN', admin: true, mode: true });
    expect(adminMode.body.all).toBe(true);
    expect(adminMode.body.nodes.map((n: Json) => n.id).sort()).toEqual([a, b].sort());
    // A non-admin asking for admin mode gets their own list.
    expect(
      (await api('GET', '/api/remote-nodes', { user: 'U_BOB', mode: true })).body.nodes.map((n: Json) => n.id),
    ).toEqual([b]);
  });

  it('needs a person signed in: no sign-in 401, the viewer token 403', async () => {
    expect((await api('GET', '/api/remote-nodes')).status).toBe(401);
    expect((await api('GET', '/api/remote-nodes', { bearer: true })).status).toBe(403);
  });

  it('delete: CSRF first, then owner or admin mode; a deleted node is gone from the list and audited', async () => {
    const a = await nodeOf('U_ALICE', 'alice-mbp');
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_ALICE' })).status).toBe(403);
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_BOB', csrf: true })).status).toBe(403);
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_ADMIN', admin: true, csrf: true })).status).toBe(
      403,
    );
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_BOB', mode: true, csrf: true })).status).toBe(403);
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { bearer: true, csrf: true })).status).toBe(403);
    expect(main.services.registry.get(a)?.revokedAt).toBeUndefined();

    const done = await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_ALICE', csrf: true });
    expect(done.status).toBe(200);
    expect(main.services.registry.get(a)).toMatchObject({ publicKey: '', revokedAt: expect.any(String) });
    expect((await api('GET', '/api/remote-nodes', { user: 'U_ALICE' })).body.nodes).toEqual([]);
    // Deleting it again ends whatever of it is still connected and answers 200 (review round 1, #1547) — the same
    // owner check first.
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_BOB', csrf: true })).status).toBe(403);
    expect((await api('DELETE', `/api/remote-nodes/${a}`, { user: 'U_ALICE', csrf: true })).status).toBe(200);
    expect(auditLines().find((l) => l.action === 'node.revoke')).toMatchObject({
      actor: 'U_ALICE',
      nodeId: a,
      owner: 'U_ALICE',
    });
  });

  it('an admin in admin mode deletes anyone’s node', async () => {
    const b = await nodeOf('U_BOB', 'bob-mini');
    const res = await api('DELETE', `/api/remote-nodes/${b}`, { user: 'U_ADMIN', admin: true, mode: true, csrf: true });
    expect(res.status).toBe(200);
    expect(main.services.registry.get(b)?.revokedAt).toBeDefined();
    expect(auditLines().find((l) => l.action === 'node.revoke')).toMatchObject({ actor: 'U_ADMIN', owner: 'U_BOB' });
  });

  it('an unknown node id is 404', async () => {
    expect(
      (await api('DELETE', '/api/remote-nodes/node_0000000000000000', { user: 'U_ALICE', csrf: true })).status,
    ).toBe(404);
  });
});
