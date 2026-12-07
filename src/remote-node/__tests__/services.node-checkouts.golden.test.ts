/**
 * RN-9 (#1540) — the checkout choice exists only with both remote-node switches on: the web server builds the services
 * (and registers the routes) with registration alone, and then nothing of RN-9's judgment is loaded — not
 * `node-checkouts`, in the real module cache. With both on it is loaded once, when a user surface first asks (a root
 * added, a checkout chosen). No production module imports it as a value but the services' one lazy load.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = path.join(__dirname, '..', '..', '..');
let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn9-golden-'));
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** Run `body` in a fresh Node with the services built on `dataDir`; its last stdout line, parsed. */
function inFreshNode(config: Record<string, unknown>, body: string): unknown {
  const script = [
    "const config = require('./src/remote-nodes-config');",
    `config.setRemoteNodesConfig(${JSON.stringify(config)});`,
    "require('./src/remote-node/routes');",
    "const { createRemoteNodeServices } = require('./src/remote-node/services');",
    `const services = createRemoteNodeServices({ dataDir: ${JSON.stringify(dataDir)}, gitAuthority: { mint: async () => ({}), revoke: async () => undefined } });`,
    "const loaded = () => Object.keys(require.cache).filter((k) => /node-checkouts\\.(?:js|ts)$/.test(k)).length;",
    body,
  ].join('\n');
  const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: REPO,
    env: { ...process.env, NODE_OPTIONS: '' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return JSON.parse(out.trim().split('\n').pop() as string);
}

describe('RN-9 — golden: the checkout judgment loads only with both switches on, when asked', () => {
  it('registration alone: the services and routes load no node-checkouts', () => {
    const result = inFreshNode(
      { registration: true, publicUrl: 'https://soma.example' },
      'services.gitCredentials.close(); process.stdout.write(JSON.stringify({ loaded: loaded() }));',
    );
    expect(result).toEqual({ loaded: 0 });
  }, 90_000);

  it('both on: not loaded at boot, loaded by the first checkout question', () => {
    const result = inFreshNode(
      { registration: true, dispatch: true, publicUrl: 'https://soma.example' },
      [
        'const before = loaded();',
        "void services.userNodes.checkouts.check('node_0000000000000000', '/x/y').then(() => {",
        '  services.gitCredentials.close();',
        '  process.stdout.write(JSON.stringify({ before, after: loaded() }));',
        '});',
      ].join('\n'),
    );
    // An unknown node is refused before anything is judged — the module is still not needed.
    expect(result).toEqual({ before: 0, after: 0 });
  }, 90_000);

  it('both on, a known node: the first checkout question loads it', () => {
    const result = inFreshNode(
      { registration: true, dispatch: true, publicUrl: 'https://soma.example' },
      [
        "const row = services.registry.add({ owner: 'U1', name: 'n', os: 'darwin', arch: 'arm64', cores: 1, memBytes: 1, workRoot: '/w/soma-work', publicKey: 'cHVibGlj' });",
        'const before = loaded();',
        "void services.userNodes.checkouts.check(row.id, '/x/y').then(() => {",
        '  services.gitCredentials.close();',
        '  process.stdout.write(JSON.stringify({ before, after: loaded() }));',
        '});',
      ].join('\n'),
    );
    expect(result).toEqual({ before: 0, after: 1 });
  }, 90_000);

  it('no production module imports node-checkouts as a value: types only, and the services’ lazy loads', () => {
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
    const offenders: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/^import\s+(?!type\b)[^;]*from\s+'[^']*node-checkouts'/gm)) {
        offenders.push(`${path.relative(root, file)}: ${match[0].slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
    const services = fs.readFileSync(path.join(root, 'remote-node', 'services.ts'), 'utf8');
    expect(services).toContain("await import('./node-checkouts')");
  });
});
