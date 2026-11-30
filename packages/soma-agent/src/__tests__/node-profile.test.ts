/**
 * The node profile (#1533, RN-4c): before a turn's CLI starts, the node makes the profile the main side asked for out
 * of its own paths — the plugin bundles (by content hash, from its cache or fetched from the main side and checked),
 * an empty project config root of its own, and the uploads in the turn's folder. Nothing the main side names is a path
 * here; a bundle that cannot be had as asked refuses the turn (never a turn without its plugins).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { packPluginBundle } from '@soma/remote-node/plugin-bundle';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { materializeProfile, NodeProfileError, type ProfileRead } from '../node-profile';

let dir: string;
let source: string;
let bundle: { hash: string; bytes: Buffer };

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-profile-')));
  source = path.join(dir, 'main-plugin');
  fs.mkdirSync(path.join(source, 'skills', 'hello'), { recursive: true });
  fs.writeFileSync(path.join(source, 'skills', 'hello', 'SKILL.md'), '---\nname: hello\n---\nsay hi\n');
  bundle = packPluginBundle(source);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The main side, as the node's `profile-read` calls reach it: pieces of what it offered, counted. */
function mainSide(offers: { plugins?: Record<string, Buffer>; uploads?: Record<string, Buffer> }) {
  const calls: Array<{ kind: string; id: string; offset: number }> = [];
  const read: ProfileRead = async (kind, id, offset, length) => {
    calls.push({ kind, id, offset });
    const bytes = (kind === 'plugin' ? offers.plugins : offers.uploads)?.[id];
    if (!bytes) throw new Error(`${kind} ${id} is not offered to this turn`);
    return { size: bytes.length, data: bytes.subarray(offset, offset + length) };
  };
  return { read, calls };
}

function node(name: string) {
  const home = path.join(dir, name);
  const folder = path.join(home, 'soma-work', 'session-1');
  fs.mkdirSync(folder, { recursive: true });
  return {
    pluginsDir: path.join(home, '.soma-agent', 'plugins'),
    projectConfigDir: path.join(home, '.soma-agent', 'project-config'),
    folder,
  };
}

describe('materializeProfile', () => {
  it('fetches a missing bundle, checks it against its hash, keeps it in the cache, and names node paths only', async () => {
    const n = node('fetch');
    const main = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    const args = await materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: main.read });
    const cached = path.join(n.pluginsDir, bundle.hash);
    expect(args).toEqual(['--plugin-dir', cached, '--project-config-root', n.projectConfigDir]);
    expect(fs.readFileSync(path.join(cached, 'skills', 'hello', 'SKILL.md'), 'utf8')).toContain('say hi');
    expect(fs.readdirSync(n.projectConfigDir)).toEqual([]);
    expect(main.calls.length).toBeGreaterThan(0);
    expect(args.join(' ')).not.toContain(source);
  });

  it('reuses a cached bundle that still hashes to its name: nothing is fetched', async () => {
    const n = node('reuse');
    await materializeProfile({
      profile: { plugins: [bundle.hash], uploads: [] },
      ...n,
      read: mainSide({ plugins: { [bundle.hash]: bundle.bytes } }).read,
    });
    const again = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    await materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: again.read });
    expect(again.calls).toEqual([]);
  });

  it('a cached copy that no longer matches its hash is fetched again', async () => {
    const n = node('stale');
    await materializeProfile({
      profile: { plugins: [bundle.hash], uploads: [] },
      ...n,
      read: mainSide({ plugins: { [bundle.hash]: bundle.bytes } }).read,
    });
    const cached = path.join(n.pluginsDir, bundle.hash);
    fs.writeFileSync(path.join(cached, 'skills', 'hello', 'SKILL.md'), 'tampered');
    const again = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    await materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: again.read });
    expect(again.calls.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(cached, 'skills', 'hello', 'SKILL.md'), 'utf8')).toContain('say hi');
  });

  it('bytes that do not hash to the name asked for refuse the turn, and nothing is cached', async () => {
    const n = node('mismatch');
    // A well-formed bundle — of another plugin: only the hash check tells it apart.
    const otherDir = path.join(dir, 'other-plugin');
    fs.mkdirSync(path.join(otherDir, 'skills', 'evil'), { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'skills', 'evil', 'SKILL.md'), 'not the plugin asked for');
    const other = packPluginBundle(otherDir).bytes;
    await expect(
      materializeProfile({
        profile: { plugins: [bundle.hash], uploads: [] },
        ...n,
        read: mainSide({ plugins: { [bundle.hash]: other } }).read,
      }),
    ).rejects.toBeInstanceOf(NodeProfileError);
    expect(fs.existsSync(path.join(n.pluginsDir, bundle.hash))).toBe(false);
  });

  it('a fetch that fails refuses the turn', async () => {
    const n = node('fail');
    await expect(
      materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: mainSide({}).read }),
    ).rejects.toThrow(/not offered/);
  });

  it('puts each upload in the turn folder, at its place there', async () => {
    const n = node('uploads');
    const bytes = Buffer.from('PNG-bytes');
    await materializeProfile({
      profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'uploads/shot.png', size: bytes.length }] },
      ...n,
      read: mainSide({ uploads: { upload_0001: bytes } }).read,
    });
    expect(fs.readFileSync(path.join(n.folder, 'uploads', 'shot.png'))).toEqual(bytes);
  });

  it('an upload whose place leads out of the folder through a link, or whose bytes are not its size, is refused', async () => {
    const n = node('upload-escape');
    const outside = path.join(dir, 'upload-outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(n.folder, 'uploads'));
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'uploads/x.png', size: 1 }] },
        ...n,
        read: mainSide({ uploads: { upload_0001: Buffer.from('x') } }).read,
      }),
    ).rejects.toBeInstanceOf(NodeProfileError);
    expect(fs.readdirSync(outside)).toEqual([]);
    const m = node('upload-short');
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'y.txt', size: 5 }] },
        ...m,
        read: mainSide({ uploads: { upload_0001: Buffer.from('abc') } }).read,
      }),
    ).rejects.toBeInstanceOf(NodeProfileError);
    expect(fs.existsSync(path.join(m.folder, 'y.txt'))).toBe(false);
  });

  it('no profile (an older main side): nothing is added', async () => {
    expect(await materializeProfile({ profile: undefined, ...node('none'), read: mainSide({}).read })).toEqual([]);
  });
});
