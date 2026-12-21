/**
 * RN-10a (#1675) — the bundle the build makes names its own version in its banner, the one `soma-agent version` prints
 * and package.json holds: the main side offers nodes an update by it, and a node checks a new bundle by running that
 * command before it takes it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAgentBundle } from '../agent-bundle';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const VERSION: string = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'packages', 'soma-agent', 'package.json'), 'utf8'),
).version;

let dir: string;
let bundle: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bundle-build-'));
  bundle = path.join(dir, 'soma-agent.mjs');
  const build = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/build/agent-bundle.cjs'), bundle], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(build.stderr).toBe('');
  expect(build.status).toBe(0);
}, 180_000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the built agent bundle', () => {
  it('names the version of packages/soma-agent in its banner', () => {
    expect(readAgentBundle(bundle)?.version).toBe(VERSION);
  });

  it('`soma-agent version` prints the same version (what a node checks before it takes a new bundle)', () => {
    const run = spawnSync(process.execPath, [bundle, 'version'], { encoding: 'utf8', timeout: 30_000 });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(`soma-agent ${VERSION}\n`);
  });
});
