/**
 * The node registry (#1529, .prd/42 §1): `DATA_DIR/remote-nodes.json`, written atomically with a `.bak`. A deleted node
 * keeps its row (who, when) but loses its key — nothing can log in as it again.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_NODES_FILE, RemoteNodeRegistry } from '../registry';

let dataDir: string;
let now: number;
let registry: RemoteNodeRegistry;
const KEY = generateNodeKeyPair().publicKey;
const NODE = {
  owner: 'U_ALICE',
  name: 'alice-mbp',
  os: 'darwin',
  arch: 'arm64',
  cores: 12,
  memBytes: 34_359_738_368,
  workRoot: '/Users/alice/soma-work',
  publicKey: KEY,
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-nodes-'));
  now = 1_800_000_000_000;
  registry = new RemoteNodeRegistry({ dataDir, now: () => now });
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe('remote node registry', () => {
  it('an empty registry lists nothing (no file yet)', () => {
    expect(registry.list()).toEqual([]);
    expect(registry.get('node_x')).toBeUndefined();
  });

  it('add keeps every field, a fresh id, and the time; get and list read it back from disk', () => {
    const node = registry.add(NODE);
    expect(node.id).toMatch(/^node_[0-9a-f]{16}$/);
    expect(node).toMatchObject({ ...NODE, kind: 'personal', createdAt: new Date(now).toISOString(), lastSeen: null });
    expect(node.revokedAt).toBeUndefined();
    const fresh = new RemoteNodeRegistry({ dataDir, now: () => now });
    expect(fresh.get(node.id)).toEqual(node);
    expect(fresh.list()).toEqual([node]);
    expect(registry.add(NODE).id).not.toBe(node.id);
    expect(fs.statSync(path.join(dataDir, REMOTE_NODES_FILE)).mode & 0o777).toBe(0o600);
  });

  it('revoke drops the key and stamps the time; the row stays; a second revoke is a no-op', () => {
    const node = registry.add(NODE);
    now += 5_000;
    const revoked = registry.revoke(node.id);
    expect(revoked).toMatchObject({
      id: node.id,
      owner: 'U_ALICE',
      publicKey: '',
      revokedAt: new Date(now).toISOString(),
    });
    const fresh = new RemoteNodeRegistry({ dataDir, now: () => now });
    expect(fresh.get(node.id)?.publicKey).toBe('');
    expect(fs.readFileSync(path.join(dataDir, REMOTE_NODES_FILE), 'utf8')).not.toContain(KEY);
    // Again: the row as it is (a retried delete makes sure the .bak holds it too), unchanged.
    expect(registry.revoke(node.id)).toEqual(revoked);
    expect(registry.revoke('node_missing')).toBeUndefined();
    expect(registry.active()).toEqual([]);
  });

  it('touch records lastSeen; hello updates what the machine reports', () => {
    const node = registry.add(NODE);
    now += 1_000;
    registry.touch(node.id);
    expect(registry.get(node.id)?.lastSeen).toBe(new Date(now).toISOString());
    registry.recordHello(node.id, { os: 'darwin', arch: 'arm64', cores: 16, memBytes: 1, workRoot: '/w' });
    expect(registry.get(node.id)).toMatchObject({ cores: 16, memBytes: 1, workRoot: '/w' });
    registry.touch('node_missing');
    expect(registry.list()).toHaveLength(1);
  });

  it('a delete survives falling back to the .bak: the key does not come back (review R1)', () => {
    const node = registry.add(NODE);
    registry.touch(node.id);
    registry.revoke(node.id);
    fs.writeFileSync(path.join(dataDir, REMOTE_NODES_FILE), 'garbage');
    const recovered = new RemoteNodeRegistry({ dataDir }).get(node.id);
    expect(recovered).toMatchObject({ publicKey: '', revokedAt: expect.any(String) });
    expect(fs.readFileSync(path.join(dataDir, `${REMOTE_NODES_FILE}.bak`), 'utf8')).not.toContain(KEY);
  });

  it('a delete is one write: when the .bak refresh after it fails, the delete stands and does not throw (review round 1, #1547)', () => {
    const node = registry.add(NODE);
    const target = registry as unknown as { save(state: unknown): void };
    const real = target.save.bind(target);
    let calls = 0;
    const spy = vi.spyOn(target, 'save').mockImplementation((state: unknown) => {
      calls += 1;
      if (calls === 2) throw new Error('atomic-json: failed to write: ENOSPC');
      real(state);
    });
    expect(registry.revoke(node.id)).toMatchObject({ publicKey: '', revokedAt: expect.any(String) });
    spy.mockRestore();
    expect(new RemoteNodeRegistry({ dataDir }).get(node.id)).toMatchObject({
      publicKey: '',
      revokedAt: expect.any(String),
    });
  });

  /** Make the `n`-th registry write from now fail before it touches the disk; `also` runs first (review round 2). */
  function failWrite(n: number, also: () => void = () => undefined) {
    const target = registry as unknown as { save(state: unknown): void };
    const real = target.save.bind(target);
    let calls = 0;
    return vi.spyOn(target, 'save').mockImplementation((state: unknown) => {
      calls += 1;
      if (calls === n) {
        also();
        throw new Error('atomic-json: failed to write: ENOSPC');
      }
      real(state);
    });
  }

  it('the .bak refresh after a delete fails: the stale .bak goes, so a damaged live file never brings the key back (review round 2, #1547)', () => {
    const node = registry.add(NODE);
    registry.touch(node.id);
    const spy = failWrite(2);
    registry.revoke(node.id);
    spy.mockRestore();
    const bak = path.join(dataDir, `${REMOTE_NODES_FILE}.bak`);
    if (fs.existsSync(bak)) expect(fs.readFileSync(bak, 'utf8')).not.toContain(KEY);
    fs.writeFileSync(path.join(dataDir, REMOTE_NODES_FILE), 'garbage');
    let after: unknown;
    try {
      after = new RemoteNodeRegistry({ dataDir }).get(node.id);
    } catch {
      after = 'refused';
    }
    expect(after === 'refused' || (after as { publicKey?: string })?.publicKey === '').toBe(true);
  });

  it('…and when the stale .bak cannot be removed either, the delete fails — the live file still holds it', () => {
    const node = registry.add(NODE);
    registry.touch(node.id);
    const spy = failWrite(2, () => fs.chmodSync(dataDir, 0o500));
    try {
      expect(() => registry.revoke(node.id)).toThrow();
    } finally {
      fs.chmodSync(dataDir, 0o700);
      spy.mockRestore();
    }
    expect(new RemoteNodeRegistry({ dataDir }).get(node.id)).toMatchObject({
      publicKey: '',
      revokedAt: expect.any(String),
    });
    // A retried delete makes the .bak right.
    expect(registry.revoke(node.id)).toMatchObject({ publicKey: '' });
    expect(fs.readFileSync(path.join(dataDir, `${REMOTE_NODES_FILE}.bak`), 'utf8')).not.toContain(KEY);
  });

  it('a damaged live file falls back to the .bak; both damaged refuses instead of reporting no nodes', () => {
    const a = registry.add(NODE);
    registry.add({ ...NODE, name: 'second' });
    const file = path.join(dataDir, REMOTE_NODES_FILE);
    fs.writeFileSync(file, 'garbage');
    expect(new RemoteNodeRegistry({ dataDir }).get(a.id)?.name).toBe('alice-mbp');
    fs.writeFileSync(`${file}.bak`, 'garbage');
    expect(() => new RemoteNodeRegistry({ dataDir }).list()).toThrow();
  });
});
