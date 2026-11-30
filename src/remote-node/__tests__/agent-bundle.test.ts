/**
 * Where the main host finds the node agent it serves (#1529): `dist/agent/soma-agent.mjs` under the runtime root —
 * the path `src/cli/production-seams.ts` names for the runtime bundle contract — and its sha256, which the install
 * script carries and the bundle route checks.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PACKAGED_AGENT_BUNDLE, RUNTIME_ASSETS } from '../../cli/production-seams';
import { AGENT_BUNDLE_RELATIVE_PATH, defaultAgentBundlePath, readAgentBundle } from '../agent-bundle';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bundle-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('agent bundle', () => {
  it('one path: the daemon serves what production-seams names and doctor checks', () => {
    expect(AGENT_BUNDLE_RELATIVE_PATH).toBe('dist/agent/soma-agent.mjs');
    expect(PACKAGED_AGENT_BUNDLE).toBe(AGENT_BUNDLE_RELATIVE_PATH);
    expect(RUNTIME_ASSETS).toContainEqual({ path: PACKAGED_AGENT_BUNDLE, required: true });
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    expect(defaultAgentBundlePath()).toBe(path.join(repoRoot, AGENT_BUNDLE_RELATIVE_PATH));
  });

  it('reads the bytes and their sha256; a missing file is undefined', () => {
    const file = path.join(dir, 'soma-agent.mjs');
    expect(readAgentBundle(file)).toBeUndefined();
    fs.writeFileSync(file, 'one');
    expect(readAgentBundle(file)).toMatchObject({
      sha256: createHash('sha256').update('one').digest('hex'),
      size: 3,
    });
    expect(readAgentBundle(file)?.bytes.toString()).toBe('one');
  });

  it('follows a rebuild (another size or mtime)', () => {
    const file = path.join(dir, 'soma-agent.mjs');
    fs.writeFileSync(file, 'one');
    const first = readAgentBundle(file)?.sha256;
    fs.writeFileSync(file, 'second build');
    expect(readAgentBundle(file)?.sha256).toBe(createHash('sha256').update('second build').digest('hex'));
    expect(readAgentBundle(file)?.sha256).not.toBe(first);
  });
});
