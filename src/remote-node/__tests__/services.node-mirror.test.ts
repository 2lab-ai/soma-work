/**
 * RN-8 (#1539, (b)): the conversation mirror exists only with both remote-node switches on. The web server builds the
 * services with registration alone; with `dispatch` off nothing of RN-8 is loaded — not the mirror module, in the
 * real module cache — and no node turn asks for a mirror. With both on, the services load it once, when asked (the
 * daemon asks at boot), and the node-turn port uses it from then on. The live hello's agent version is what the port
 * asks the node by.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitTokenAuthority } from '../git-credentials';

let dataDir: string;
const authority: GitTokenAuthority = { mint: vi.fn(), revoke: vi.fn(async () => undefined) } as never;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-services-mirror-'));
});

afterEach(async () => {
  const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
  setRemoteNodesConfig({ registration: false, publicUrl: '' });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('RN-8 — a registration-only host never loads the conversation mirror', () => {
  it('registration alone: the services (as the web server builds them) evaluate no `conversation-mirror`', async () => {
    vi.resetModules();
    const loaded = vi.fn();
    vi.doMock('../conversation-mirror', async (importOriginal) => {
      loaded();
      return importOriginal();
    });
    try {
      const config = await import('../../remote-nodes-config');
      config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });
      const fresh = await import('../services');
      const services = fresh.createRemoteNodeServices({ dataDir, gitAuthority: authority });
      expect(loaded).not.toHaveBeenCalled();
      expect(await services.conversationMirror()).toBeUndefined();
      expect(loaded).not.toHaveBeenCalled();
      services.gitCredentials.close();
      // Both switches on: loaded once, when asked, and the same mirror every time.
      config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example', dispatch: true });
      const on = fresh.createRemoteNodeServices({ dataDir, gitAuthority: authority });
      const mirror = await on.conversationMirror();
      expect(mirror).toBeDefined();
      expect(await on.conversationMirror()).toBe(mirror);
      expect(loaded).toHaveBeenCalledTimes(1);
      on.gitCredentials.close();
    } finally {
      vi.doUnmock('../conversation-mirror');
      vi.resetModules();
    }
  });

  it('(b) golden, over the real module cache: registration alone loads no RN-8 module', async () => {
    const { execFileSync } = await import('node:child_process');
    const script = [
      "const config = require('./src/remote-nodes-config');",
      "config.setRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example' });",
      "const { createRemoteNodeServices } = require('./src/remote-node/services');",
      `const services = createRemoteNodeServices({ dataDir: ${JSON.stringify(dataDir)}, gitAuthority: { mint: async () => ({}), revoke: async () => undefined } });`,
      'void services.conversationMirror().then((m) => {',
      '  const loaded = Object.keys(require.cache).filter((k) => /conversation-mirror\\.(?:js|ts)$/.test(k));',
      '  services.gitCredentials.close();',
      '  process.stdout.write(JSON.stringify({ loaded, mirror: m === undefined ? null : typeof m }));',
      '});',
    ].join('\n');
    const repo = path.join(__dirname, '..', '..', '..');
    const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: repo,
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(JSON.parse(out.trim().split('\n').pop() as string)).toEqual({ loaded: [], mirror: null });
  }, 90_000);

  it('no production module imports `conversation-mirror` as a value: types only, and the services’ one lazy load', () => {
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
      /import\s+(?!type\b)[^;]*?from\s+['"]\.{1,2}\/[^'"]*conversation-mirror['"]/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(valueImports.map((f) => path.relative(root, f))).toEqual([]);
    const lazy = files.filter((file) =>
      /import\(\s*['"]\.{1,2}\/[^'"]*conversation-mirror['"]\s*\)/.test(fs.readFileSync(file, 'utf8')),
    );
    expect(lazy.map((f) => path.relative(root, f))).toEqual(['remote-node/services.ts']);
  });
});

describe('remote node services — the conversation mirror', () => {
  it('both switches on: the node-turn port asks a node by its live hello', async () => {
    const { createRemoteNodeServices } = await import('../services');
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority, dispatch: true });
    expect(services.hub.agentVersionOf('nope')).toBeUndefined();
    const mirror = await services.conversationMirror();
    expect(mirror?.proven('node_a', '0f1e2d3c-4b5a-4968-8776-655443322110')).toMatchObject({ complete: false });
    services.gitCredentials.close();
  });
});
