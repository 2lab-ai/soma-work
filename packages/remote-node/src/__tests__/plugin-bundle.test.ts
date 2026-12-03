/**
 * A plugin bundle (#1533, RN-4c): a plugin folder in one canonical form, named by its content's SHA-256 — the main side
 * offers a node turn its plugins by that name, the node keeps them by it and uses a cached copy only while it still
 * hashes to it.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PluginBundleError, packPluginBundle, unpackPluginBundle } from '../plugin-bundle';

let dir: string;

function plugin(name: string, files: Record<string, string>, executable: string[] = []): string {
  const root = path.join(dir, name);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  for (const file of executable) fs.chmodSync(path.join(root, file), 0o755);
  return root;
}

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-bundle-')));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('plugin bundles', () => {
  const files = {
    '.claude-plugin/plugin.json': '{"name":"p"}',
    'skills/a/SKILL.md': '# a',
    'bin/run.sh': '#!/bin/sh\necho hi\n',
  };

  it('is named by the SHA-256 of its canonical bytes, the same for the same content wherever it lies', () => {
    const one = packPluginBundle(plugin('one', files, ['bin/run.sh']));
    const two = packPluginBundle(plugin('two', files, ['bin/run.sh']));
    expect(one.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(one.hash).toBe(createHash('sha256').update(one.bytes).digest('hex'));
    expect(two.hash).toBe(one.hash);
    expect(two.bytes.equals(one.bytes)).toBe(true);
  });

  it('changes name when a file, a name or the executable bit changes', () => {
    const base = packPluginBundle(plugin('base', files, ['bin/run.sh'])).hash;
    expect(packPluginBundle(plugin('text', { ...files, 'skills/a/SKILL.md': '# b' }, ['bin/run.sh'])).hash).not.toBe(
      base,
    );
    expect(packPluginBundle(plugin('mode', files)).hash).not.toBe(base);
    const renamed = { ...files, 'skills/b/SKILL.md': '# a' } as Record<string, string>;
    delete renamed['skills/a/SKILL.md'];
    expect(packPluginBundle(plugin('renamed', renamed, ['bin/run.sh'])).hash).not.toBe(base);
  });

  it('leaves out .git and links (a link could lead anywhere on the node)', () => {
    const root = plugin('extras', files, ['bin/run.sh']);
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: x');
    fs.symlinkSync('/etc', path.join(root, 'etc-link'));
    expect(packPluginBundle(root).hash).toBe(packPluginBundle(plugin('plain', files, ['bin/run.sh'])).hash);
  });

  it('unpacks to the same content (and the same name again)', () => {
    const source = plugin('source', files, ['bin/run.sh']);
    const bundle = packPluginBundle(source);
    const target = path.join(dir, 'unpacked');
    unpackPluginBundle(bundle.bytes, target);
    expect(fs.readFileSync(path.join(target, 'skills/a/SKILL.md'), 'utf8')).toBe('# a');
    expect(fs.statSync(path.join(target, 'bin/run.sh')).mode & 0o111).not.toBe(0);
    expect(packPluginBundle(target).hash).toBe(bundle.hash);
  });

  it('refuses a bundle over the cap, and bytes that name a path out of the target', () => {
    expect(() => packPluginBundle(plugin('big', { 'a.txt': 'x'.repeat(5000) }), 1000)).toThrow(PluginBundleError);
    const evil = Buffer.concat([
      Buffer.from('soma-plugin-bundle/1\n'),
      Buffer.from(`${JSON.stringify({ p: '../escaped', t: 'f', x: false, n: 1 })}\n`),
      Buffer.from('x'),
    ]);
    const target = path.join(dir, 'evil');
    // Refused by the path check itself (not only because no folder entry came before it).
    expect(() => unpackPluginBundle(evil, target)).toThrow(/names a path it may not/);
    expect(fs.existsSync(path.join(dir, 'escaped'))).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });
});
