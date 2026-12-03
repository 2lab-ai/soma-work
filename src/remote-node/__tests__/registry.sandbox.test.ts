/**
 * D3 (#1533, RN-4c): a personal node's sandbox is on unless its owner turns it off — a per-node value in the registry
 * that only the owner changes (an admin cannot, admin mode or not), kept across restarts, and gone with the node.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeSandboxSwitchRefusedError, RemoteNodeRegistry } from '../registry';

let dataDir: string;
let registry: RemoteNodeRegistry;
const NODE = {
  owner: 'U_ALICE',
  name: 'alice-mbp',
  os: 'darwin',
  arch: 'arm64',
  cores: 12,
  memBytes: 34_359_738_368,
  workRoot: '/Users/alice/soma-work',
  publicKey: generateNodeKeyPair().publicKey,
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-sandbox-'));
  registry = new RemoteNodeRegistry({ dataDir });
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe('the node sandbox switch (D3)', () => {
  it('is on by default; the owner turns it off and on again, and it is read back from disk', () => {
    const node = registry.add(NODE);
    expect(node.sandboxOff).toBeUndefined();
    expect(registry.setSandbox(node.id, 'U_ALICE', { off: true }).sandboxOff).toBe(true);
    expect(new RemoteNodeRegistry({ dataDir }).get(node.id)?.sandboxOff).toBe(true);
    expect(registry.setSandbox(node.id, 'U_ALICE', { off: false }).sandboxOff).toBeUndefined();
    expect(registry.get(node.id)?.sandboxOff).toBeUndefined();
  });

  it('nobody but the owner changes it — an admin neither; a deleted or unknown node neither', () => {
    const node = registry.add(NODE);
    expect(() => registry.setSandbox(node.id, 'U_ADMIN', { off: true })).toThrow(NodeSandboxSwitchRefusedError);
    expect(registry.get(node.id)?.sandboxOff).toBeUndefined();
    expect(() => registry.setSandbox('node_missing', 'U_ALICE', { off: true })).toThrow(NodeSandboxSwitchRefusedError);
    registry.revoke(node.id);
    expect(() => registry.setSandbox(node.id, 'U_ALICE', { off: true })).toThrow(NodeSandboxSwitchRefusedError);
  });

  it('a row with a damaged value is refused on read (never taken as off)', () => {
    const node = registry.add(NODE);
    const file = path.join(dataDir, 'remote-nodes.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.nodes[0].sandboxOff = 'yes';
    fs.writeFileSync(file, JSON.stringify(raw));
    fs.rmSync(`${file}.bak`, { force: true });
    expect(() => registry.get(node.id)).toThrow();
  });
});
