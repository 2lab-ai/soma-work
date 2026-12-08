/**
 * RN-7 (#1538): a node card's reads exist only with both remote-node switches on. The web server builds the services
 * with registration alone; with `dispatch` off there is no reader (no node card runs, nothing is installed — a switch
 * off changes nothing), and its module is never loaded: the services load it lazily, the one load of it (as RN-6's
 * node process source, review round 2 of #1607).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitTokenAuthority } from '../git-credentials';

let dataDir: string;
const authority: GitTokenAuthority = { mint: vi.fn(), revoke: vi.fn(async () => undefined) } as never;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-services-reads-'));
});

afterEach(async () => {
  const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
  setRemoteNodesConfig({ registration: false, publicUrl: '' });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('RN-7 — a registration-only host never loads the node card reads', () => {
  it('registration alone: building the services (as the web server does) evaluates no `node-reads`', async () => {
    vi.resetModules();
    const loaded = vi.fn();
    vi.doMock('../node-reads', async (importOriginal) => {
      loaded();
      return importOriginal();
    });
    try {
      const config = await import('../../remote-nodes-config');
      config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });
      const fresh = await import('../services');
      const services = fresh.createRemoteNodeServices({ dataDir, gitAuthority: authority });
      expect(loaded).not.toHaveBeenCalled();
      expect(await services.nodeCardReads()).toBeUndefined();
      expect(loaded).not.toHaveBeenCalled();
      services.gitCredentials.close();
      // Both switches on: loaded once, when the reads are asked for, and the same reads every time.
      config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example', dispatch: true });
      const on = fresh.createRemoteNodeServices({ dataDir, gitAuthority: authority });
      const reads = await on.nodeCardReads();
      expect(typeof reads).toBe('function');
      expect(await on.nodeCardReads()).toBe(reads);
      expect(loaded).toHaveBeenCalledTimes(1);
      on.gitCredentials.close();
    } finally {
      vi.doUnmock('../node-reads');
      vi.resetModules();
    }
  });

  it('R1 F7 — registration alone evaluates no module of the reads’ shapes either: the wire package’s `node-reads` stays unloaded', async () => {
    // The package module itself, as Node loads it (the services and the hub load the wire package's built files): not
    // in the module cache once a registration-only host built its services — the hub and the control frames read the
    // reads' sizes from a module that holds nothing else.
    const { execFileSync } = await import('node:child_process');
    const script = [
      "const config = require('./src/remote-nodes-config');",
      "config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });",
      "const { createRemoteNodeServices } = require('./src/remote-node/services');",
      `const services = createRemoteNodeServices({ dataDir: ${JSON.stringify(dataDir)}, gitAuthority: { mint: async () => ({}), revoke: async () => undefined } });`,
      'const loaded = Object.keys(require.cache).filter((k) => /remote-node[\\/](?:dist|src)[\\/]node-reads\\.(?:js|ts)$/.test(k));',
      'services.gitCredentials.close();',
      'process.stdout.write(JSON.stringify(loaded));',
    ].join('\n');
    const repo = path.join(__dirname, '..', '..', '..');
    const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: repo,
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(JSON.parse(out.trim().split('\n').pop() as string)).toEqual([]);
  }, 90_000);

  it('no production module imports `node-reads` as a value: types only, and the services’ one lazy load', () => {
    const root = path.join(__dirname, '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== '__fixtures__') walk(full);
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) files.push(full);
      }
    };
    walk(root);
    // Relative specifiers: `@soma/remote-node/node-reads` is the wire's shape of the reads, not this module.
    const valueImports = files.filter((file) =>
      /import\s+(?!type\b)[^;]*?from\s+['"]\.{1,2}\/[^'"]*node-reads['"]/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(valueImports.map((f) => path.relative(root, f))).toEqual([]);
    const lazy = files.filter((file) =>
      /import\(\s*['"]\.{1,2}\/[^'"]*node-reads['"]\s*\)/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(lazy.map((f) => path.relative(root, f))).toEqual(['remote-node/services.ts']);
  });
});

describe('remote node services — the node card reads', () => {
  it('both switches on: a reader that refuses another owner’s card before anything is asked', async () => {
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    const { createRemoteNodeServices } = await import('../services');
    const { NodeReadRefusedError } = await import('../../agent-runtime/node-placement');
    setRemoteNodesConfig({ registration: false, publicUrl: '' });
    // A test host that turns dispatch on for itself (the routes fixture) gets them the same way.
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority, dispatch: true });
    const row = services.registry.add({
      owner: 'U_OWNER',
      name: 'n',
      os: 'darwin',
      arch: 'arm64',
      cores: 8,
      memBytes: 1024,
      workRoot: '/Users/o/soma-work',
      publicKey: 'AAAA',
    });
    const reads = await services.nodeCardReads();
    if (!reads) throw new Error('no reads');
    const placement = { nodeId: row.id, workDir: '/Users/o/soma-work/card-1' };
    expect(() => reads({ ownerId: 'U_SOMEONE_ELSE', nodePlacement: placement })).toThrow(NodeReadRefusedError);
    const reader = reads({ ownerId: 'U_OWNER', nodePlacement: placement });
    expect(reader.online()).toBe(false);
    // Not online: said as such, never an empty answer.
    await expect(reader.listCheckoutDirs()).rejects.toThrow('노드 오프라인');
    services.gitCredentials.close();
  });
});
