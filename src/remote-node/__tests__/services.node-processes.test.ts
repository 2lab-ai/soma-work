/**
 * RN-6 (#1537, review round 1 — astra): the node cards' process source exists only with both remote-node switches on.
 * The web server builds the services with registration alone; with `dispatch` off there is no node process host (no
 * node card's turn to read, nothing to install on the dashboard — a switch off changes nothing), and (review round 2)
 * its module is never loaded.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitTokenAuthority } from '../git-credentials';

let dataDir: string;
const authority: GitTokenAuthority = { mint: vi.fn(), revoke: vi.fn(async () => undefined) } as never;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-services-procs-'));
});

afterEach(async () => {
  const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
  setRemoteNodesConfig({ registration: false, publicUrl: '' });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('review round 2 (astra) — a registration-only host never loads the node process module', () => {
  it('registration alone: building the services (as the web server does) evaluates no `node-processes`', async () => {
    vi.resetModules();
    const loaded = vi.fn();
    vi.doMock('../node-processes', async (importOriginal) => {
      loaded();
      return importOriginal();
    });
    try {
      const config = await import('../../remote-nodes-config');
      config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });
      const fresh = await import('../services');
      const services = fresh.createRemoteNodeServices({ dataDir, gitAuthority: authority });
      expect(loaded).not.toHaveBeenCalled();
      expect(await services.nodeProcesses()).toBeUndefined();
      expect(loaded).not.toHaveBeenCalled();
      services.gitCredentials.close();
      // Both switches on: loaded once, when the host is asked for, and the same host every time.
      config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example', dispatch: true });
      const on = fresh.createRemoteNodeServices({ dataDir, gitAuthority: authority });
      const host = await on.nodeProcesses();
      expect(host?.constructor.name).toBe('NodeProcessHost');
      expect(await on.nodeProcesses()).toBe(host);
      expect(loaded).toHaveBeenCalledTimes(1);
      on.gitCredentials.close();
    } finally {
      vi.doUnmock('../node-processes');
      vi.resetModules();
    }
  });

  it('no production module imports `node-processes` as a value: types only, and the services’ one lazy load', () => {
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
    const valueImports = files.filter((file) =>
      /import\s+(?!type\b)[^;]*?from\s+['"][^'"]*\/node-processes['"]/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(valueImports.map((f) => path.relative(root, f))).toEqual([]);
    const lazy = files.filter((file) =>
      /import\(\s*['"][^'"]*\/node-processes['"]\s*\)/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(lazy.map((f) => path.relative(root, f))).toEqual(['remote-node/services.ts']);
  });
});

describe('remote node services — the node cards’ process source', () => {
  it('registration alone (dispatch off): no node process source', async () => {
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    const { createRemoteNodeServices } = await import('../services');
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    expect(await services.nodeProcesses()).toBeUndefined();
    services.gitCredentials.close();
  });

  it('both switches on: the node process source', async () => {
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    const { createRemoteNodeServices } = await import('../services');
    const { NodeProcessHost } = await import('../node-processes');
    setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example', dispatch: true });
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    expect(await services.nodeProcesses()).toBeInstanceOf(NodeProcessHost);
    services.gitCredentials.close();
    // A test host that turns dispatch on for itself (the routes fixture) gets it the same way.
    setRemoteNodesConfig({ registration: false, publicUrl: '' });
    const own = createRemoteNodeServices({ dataDir, gitAuthority: authority, dispatch: true });
    expect(await own.nodeProcesses()).toBeInstanceOf(NodeProcessHost);
    own.gitCredentials.close();
  });
});
