/**
 * RN-9 (#1540, D6-a) — a node's allowed roots live on its registry row (`allowedRoots`: absolute node paths, canonical,
 * at most {@link MAX_ALLOWED_ROOTS}), set only by the node's owner — an admin neither, admin mode or not. The node's work
 * root is not one by itself. A row whose `allowedRoots` is anything else is a damaged row (the registry refuses to read
 * it as "no roots").
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_ALLOWED_ROOTS, NodeAllowedRootRefusedError, REMOTE_NODES_FILE, RemoteNodeRegistry } from '../registry';

let dataDir: string;
let registry: RemoteNodeRegistry;

const NEW = {
  owner: 'U_OWNER',
  name: 'owner-mac',
  os: 'darwin',
  arch: 'arm64',
  cores: 8,
  memBytes: 1024,
  workRoot: '/Users/owner/soma-work',
  publicKey: 'cHVibGlj',
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-registry-'));
  registry = new RemoteNodeRegistry({ dataDir });
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe('RN-9 — a node’s allowed roots', () => {
  it('a new node has none — its work root is not one by itself', () => {
    const node = registry.add(NEW);
    expect(node.allowedRoots).toBeUndefined();
  });

  it('the owner adds and removes roots; the row keeps them across reads; adding one twice keeps one', () => {
    const node = registry.add(NEW);
    expect(registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/src').allowedRoots).toEqual(['/Users/owner/src']);
    registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/work');
    expect(registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/src').allowedRoots).toEqual([
      '/Users/owner/src',
      '/Users/owner/work',
    ]);
    expect(new RemoteNodeRegistry({ dataDir }).get(node.id)?.allowedRoots).toEqual([
      '/Users/owner/src',
      '/Users/owner/work',
    ]);
    expect(registry.removeAllowedRoot(node.id, 'U_OWNER', '/Users/owner/src').allowedRoots).toEqual([
      '/Users/owner/work',
    ]);
    // The last one gone: no roots at all (the field goes too).
    expect(registry.removeAllowedRoot(node.id, 'U_OWNER', '/Users/owner/work').allowedRoots).toBeUndefined();
  });

  it('nobody else changes them — an admin neither — nor any root of a deleted or unknown node', () => {
    const node = registry.add(NEW);
    expect(() => registry.addAllowedRoot(node.id, 'U_ADMIN', '/Users/owner/src')).toThrow(NodeAllowedRootRefusedError);
    registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/src');
    expect(() => registry.removeAllowedRoot(node.id, 'U_ADMIN', '/Users/owner/src')).toThrow(
      NodeAllowedRootRefusedError,
    );
    expect(() => registry.addAllowedRoot('node_unknown', 'U_OWNER', '/x/y')).toThrow(NodeAllowedRootRefusedError);
    registry.revoke(node.id);
    expect(() => registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/w2')).toThrow(NodeAllowedRootRefusedError);
  });

  it(`at most ${MAX_ALLOWED_ROOTS} roots; a root that is not a canonical absolute path is refused`, () => {
    const node = registry.add(NEW);
    for (let i = 0; i < MAX_ALLOWED_ROOTS; i++) registry.addAllowedRoot(node.id, 'U_OWNER', `/Users/owner/r${i}`);
    expect(() => registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/one-more')).toThrow(/16/);
    for (const bad of ['relative', '/', '/a/../b', '/a//b', '/a/', '~/src', '/a\nb']) {
      expect(() => registry.addAllowedRoot(node.id, 'U_OWNER', bad)).toThrow(NodeAllowedRootRefusedError);
    }
  });

  it('removing a root the node does not have is refused (nothing changes)', () => {
    const node = registry.add(NEW);
    registry.addAllowedRoot(node.id, 'U_OWNER', '/Users/owner/src');
    expect(() => registry.removeAllowedRoot(node.id, 'U_OWNER', '/Users/owner/other')).toThrow(
      NodeAllowedRootRefusedError,
    );
    expect(registry.get(node.id)?.allowedRoots).toEqual(['/Users/owner/src']);
  });

  it.each([
    ['not a list', '/Users/owner/src'],
    ['a relative entry', ['src']],
    ['a repeated entry', ['/a/b', '/a/b']],
    ['the file system root', ['/']],
    ['too many', Array.from({ length: MAX_ALLOWED_ROOTS + 1 }, (_, i) => `/r${i}`)],
    ['an empty list', []],
  ])('a row whose allowedRoots is %s is a damaged row', (_what, allowedRoots) => {
    const node = registry.add(NEW);
    const file = path.join(dataDir, REMOTE_NODES_FILE);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.nodes[0] = { ...raw.nodes[0], allowedRoots };
    fs.writeFileSync(file, JSON.stringify(raw));
    fs.rmSync(`${file}.bak`, { force: true });
    expect(() => new RemoteNodeRegistry({ dataDir }).get(node.id)).toThrow();
  });
});
