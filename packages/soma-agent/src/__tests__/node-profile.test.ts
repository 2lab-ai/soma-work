/**
 * The node profile (#1533, RN-4c): before a turn's CLI starts, the node makes the profile the main side asked for out
 * of its own paths — the plugin bundles (by content hash, from its cache or fetched from the main side and checked),
 * an empty project config root of the turn's own, and the uploads in the turn's folder. Nothing the main side names is a
 * path here; a bundle that cannot be had as asked refuses the turn (never a turn without its plugins).
 *
 * Review R1 of #1553: the project config root is the turn's own (a fresh folder under `project-config/`, removed at
 * the turn's end) and checked as the main host checks its own — so what a sandbox-off turn leaves there reaches no
 * other turn; an upload is written through the turn's folder held open, never by a path looked at before the fetch.
 */
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { packPluginBundle, pluginBundleIndex } from '@soma/remote-node/plugin-bundle';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { materializeProfile, NodeProfileError, type ProfileRead, programFolders } from '../node-profile';
import { agentHomeOf, agentPaths } from '../paths';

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
function mainSide(offers: {
  plugins?: Record<string, Buffer>;
  uploads?: Record<string, Buffer>;
  /** What it gives for a bundle's index (a main side before agent 0.7.0 has none: `null`). */
  index?: null | ((bundle: Buffer) => Buffer);
}) {
  const calls: Array<{ kind: string; id: string; offset: number; length: number }> = [];
  let open = 0;
  let mostOpen = 0;
  const read: ProfileRead = async (kind, id, offset, length) => {
    calls.push({ kind, id, offset, length });
    mostOpen = Math.max(mostOpen, ++open);
    await new Promise((resolve) => setImmediate(resolve));
    open--;
    if (kind === 'plugin-index' && offers.index === null) throw new Error('profile-read reads a plugin or an upload');
    let bytes = (kind === 'upload' ? offers.uploads : offers.plugins)?.[id];
    if (!bytes) throw new Error(`${kind} ${id} is not offered to this turn`);
    if (kind === 'plugin-index') bytes = (offers.index ?? pluginBundleIndex)(bytes);
    return { size: bytes.length, data: bytes.subarray(offset, offset + length) };
  };
  return { read, calls, mostOpen: () => mostOpen };
}

function node(name: string) {
  const home = path.join(dir, name);
  const folder = path.join(home, 'soma-work', 'session-1');
  fs.mkdirSync(folder, { recursive: true });
  return {
    pluginsDir: path.join(home, '.soma-agent', 'plugins'),
    projectConfigDir: path.join(home, '.soma-agent', 'project-config'),
    workRoot: path.join(home, 'soma-work'),
    folder,
    // Where the test runs, `/` may be writable (a container's root): the plugin MCP check is the test's to set.
    launchDirWritable: () => false,
  };
}

/** The value after `flag` in `args`. */
const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];

describe('materializeProfile', () => {
  it('fetches a missing bundle, checks it against its hash, keeps it in the cache, and names node paths only', async () => {
    const n = node('fetch');
    const main = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    const { args } = await materializeProfile({
      profile: { plugins: [bundle.hash], uploads: [] },
      ...n,
      read: main.read,
    });
    const cached = path.join(n.pluginsDir, bundle.hash);
    const root = after(args, '--project-config-root');
    expect(args).toEqual(['--plugin-dir', cached, '--project-config-root', root]);
    expect(path.dirname(root)).toBe(n.projectConfigDir);
    expect(fs.readFileSync(path.join(cached, 'skills', 'hello', 'SKILL.md'), 'utf8')).toContain('say hi');
    expect(fs.readdirSync(root)).toEqual([]);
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

  describe('a plugin that was updated', () => {
    const big = (seed: string, size: number) => Buffer.alloc(size, seed);
    /** A plugin of `count` files of 30 KB, one small file, and the files `change` replaces, adds or (null) leaves out. */
    function version(name: string, change: Record<string, Buffer | null> = {}) {
      const root = path.join(dir, name);
      const files: Record<string, Buffer | null> = {
        'README.md': Buffer.from('read me\n'),
        'empty.txt': Buffer.alloc(0),
      };
      for (let i = 0; i < 40; i++) files[`skills/s${i}/SKILL.md`] = big(`skill ${i} `, 30_000);
      for (const [file, bytes] of Object.entries({ ...files, ...change })) {
        if (!bytes) continue;
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), bytes);
      }
      return { root, ...packPluginBundle(root) };
    }
    async function make(n: ReturnType<typeof node>, main: ReturnType<typeof mainSide>, hash: string) {
      const lines: string[] = [];
      await materializeProfile({
        profile: { plugins: [hash], uploads: [] },
        ...n,
        read: main.read,
        log: (line) => lines.push(line),
      });
      return lines;
    }
    const sentBytes = (main: ReturnType<typeof mainSide>) =>
      main.calls.filter((call) => call.kind === 'plugin').reduce((sum, call) => sum + call.length, 0);

    /** Its last file ends far past the end of any other version here. */
    const larger = () => version('larger', { 'z.bin': Buffer.alloc(300_000, 'z') });

    it('only the files no bundle here holds are fetched, and the copy is the whole new version', async () => {
      const n = node('update');
      const one = version('update-1');
      const two = version('update-2', {
        'skills/s7/SKILL.md': big('changed ', 30_000),
        'skills/s8/SKILL.md': null,
        'skills/new/SKILL.md': big('new ', 90_000),
        'README.md': Buffer.from('read me too\n'),
      });
      await make(n, mainSide({ plugins: { [one.hash]: one.bytes } }), one.hash);
      const main = mainSide({ plugins: { [two.hash]: two.bytes } });
      const lines = await make(n, main, two.hash);
      expect(packPluginBundle(path.join(n.pluginsDir, two.hash)).hash).toBe(two.hash);
      expect(sentBytes(main)).toBeGreaterThanOrEqual(120_012);
      expect(sentBytes(main)).toBeLessThan(121_000);
      expect(two.bytes.length).toBeGreaterThan(1_200_000);
      expect(lines.join('\n')).toContain('3 of 42 files were not here');
    });

    it('a file whose bytes changed at the same size is not taken for the old one', async () => {
      const n = node('same-size');
      const one = version('same-size-1', { 'README.md': Buffer.from('AAAA') });
      const two = version('same-size-2', { 'README.md': Buffer.from('BBBB') });
      await make(n, mainSide({ plugins: { [one.hash]: one.bytes } }), one.hash);
      const main = mainSide({ plugins: { [two.hash]: two.bytes } });
      await make(n, main, two.hash);
      expect(sentBytes(main)).toBe(4);
      expect(fs.readFileSync(path.join(n.pluginsDir, two.hash, 'README.md'), 'utf8')).toBe('BBBB');
      expect(fs.readFileSync(path.join(n.pluginsDir, one.hash, 'README.md'), 'utf8')).toBe('AAAA');
    });

    it('a file the newest bundle holds in another version is taken from an older one', async () => {
      const n = node('older');
      const one = version('older-1', { 'README.md': Buffer.from('AAAA'), 'old.md': Buffer.from('old') });
      const two = version('older-2', { 'README.md': Buffer.from('BBBB'), 'two.md': Buffer.from('two') });
      const back = version('older-3', {
        'README.md': Buffer.from('AAAA'),
        'old.md': Buffer.from('old'),
        'two.md': Buffer.from('two'),
        'new.md': Buffer.from('brand new'),
      });
      for (const [i, kept] of [one, two].entries()) {
        await make(n, mainSide({ plugins: { [kept.hash]: kept.bytes } }), kept.hash);
        fs.utimesSync(path.join(n.pluginsDir, kept.hash), new Date(1e6 * (i + 1)), new Date(1e6 * (i + 1)));
      }
      const main = mainSide({ plugins: { [back.hash]: back.bytes } });
      await make(n, main, back.hash);
      expect(sentBytes(main)).toBe('brand new'.length);
      expect(packPluginBundle(path.join(n.pluginsDir, back.hash)).hash).toBe(back.hash);
    });

    it('files come from any bundle here, and a damaged copy is mended from what is left of it', async () => {
      const n = node('mend');
      const one = version('mend-1');
      await make(n, mainSide({ plugins: { [one.hash]: one.bytes } }), one.hash);
      const copy = path.join(n.pluginsDir, one.hash);
      fs.writeFileSync(path.join(copy, 'skills/s3/SKILL.md'), 'tampered');
      fs.rmSync(path.join(copy, 'skills/s4/SKILL.md'));
      fs.symlinkSync('/etc/hosts', path.join(copy, 'skills/s4/SKILL.md'));
      const main = mainSide({ plugins: { [one.hash]: one.bytes } });
      await make(n, main, one.hash);
      expect(packPluginBundle(copy).hash).toBe(one.hash);
      expect(fs.lstatSync(path.join(copy, 'skills/s4/SKILL.md')).isFile()).toBe(true);
      expect(sentBytes(main)).toBeLessThan(61_000);
    });

    it('only the newest twenty bundles are searched', async () => {
      const n = node('many');
      const one = version('many-1');
      await make(n, mainSide({ plugins: { [one.hash]: one.bytes } }), one.hash);
      const old = path.join(n.pluginsDir, one.hash);
      const two = version('many-2', { 'README.md': Buffer.from('read me too\n') });
      const empty = (i: number) => path.join(n.pluginsDir, i.toString(16).padStart(64, '0'));
      const at = (seconds: number) => new Date(seconds * 1000);
      fs.utimesSync(old, at(1000), at(1000));
      for (let i = 0; i < 20; i++) {
        fs.mkdirSync(empty(i));
        fs.utimesSync(empty(i), at(2000 + i), at(2000 + i));
      }
      const all = mainSide({ plugins: { [two.hash]: two.bytes } });
      await make(n, all, two.hash);
      expect(sentBytes(all)).toBeGreaterThan(1_200_000);
      fs.rmSync(path.join(n.pluginsDir, two.hash), { recursive: true });
      fs.rmSync(empty(0), { recursive: true });
      const few = mainSide({ plugins: { [two.hash]: two.bytes } });
      await make(n, few, two.hash);
      expect(sentBytes(few)).toBe(12);
    });

    it('a plugin this node never had is fetched in pieces, several at once and each once', async () => {
      const n = node('first');
      const one = version('first-1');
      const main = mainSide({ plugins: { [one.hash]: one.bytes } });
      await make(n, main, one.hash);
      expect(main.mostOpen()).toBe(4);
      const offsets = main.calls.filter((call) => call.kind === 'plugin').map((call) => call.offset);
      expect(new Set(offsets).size).toBe(offsets.length);
      expect(sentBytes(main)).toBeLessThanOrEqual(one.bytes.length);
      expect(packPluginBundle(path.join(n.pluginsDir, one.hash)).hash).toBe(one.hash);
    });

    it.each([
      ['a main side that has no index', null, 'no index: '],
      ['an index that is not one', () => Buffer.from('not an index'), 'no index: a bundle index is not readable'],
      ['an index that comes empty', () => Buffer.alloc(0), 'no index: a bundle index is not readable'],
      ['an index of another plugin', () => pluginBundleIndex(bundle.bytes), 'its index is not of this bundle'],
      ['an index of a larger plugin', () => pluginBundleIndex(larger().bytes), 'its index is not of this bundle'],
    ])('%s: the bundle comes whole, and the log says why', async (name, index, why) => {
      const n = node(`whole-${name.length}`);
      const one = version(`whole-${name.length}-1`);
      const main = mainSide({ plugins: { [one.hash]: one.bytes }, index });
      const lines = await make(n, main, one.hash);
      expect(packPluginBundle(path.join(n.pluginsDir, one.hash)).hash).toBe(one.hash);
      expect(sentBytes(main)).toBeGreaterThanOrEqual(one.bytes.length);
      expect(lines.join('\n')).toContain(`fetching it whole (${why}`);
    });

    it('a piece that fails refuses the turn and leaves no copy', async () => {
      const n = node('broken');
      const one = version('broken-1');
      const main = mainSide({ plugins: { [one.hash]: one.bytes } });
      let asked = 0;
      let broken = 0;
      const read: ProfileRead = (kind, id, offset, length) => {
        asked++;
        return kind === 'plugin' && offset > 0 && !broken++
          ? Promise.reject(new Error('the turn ended'))
          : main.read(kind, id, offset, length);
      };
      await expect(make(n, { ...main, read }, one.hash)).rejects.toThrow('the turn ended');
      expect(fs.existsSync(path.join(n.pluginsDir, one.hash))).toBe(false);
      // One piece failed: the other reads stop too (the bundle has 19), nothing keeps asking for a refused turn.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(asked).toBeLessThan(10);
    });

    it.each(['the index', 'a piece'])('%s that comes short: the bundle is fetched whole', async (what) => {
      const n = node(`short-${what.length}`);
      const one = version(`short-${what.length}-1`);
      const main = mainSide({ plugins: { [one.hash]: one.bytes } });
      let cut = 0;
      const read: ProfileRead = async (kind, id, offset, length) => {
        const answer = await main.read(kind, id, offset, length);
        if (what === 'the index') return kind === 'plugin-index' ? { ...answer, data: Buffer.alloc(0) } : answer;
        return kind === 'plugin' && !cut++ ? { ...answer, data: answer.data.subarray(0, 3) } : answer;
      };
      const lines = await make(n, { ...main, read }, one.hash);
      expect(packPluginBundle(path.join(n.pluginsDir, one.hash)).hash).toBe(one.hash);
      expect(lines.join('\n')).toContain(
        what === 'the index'
          ? 'fetching it whole (no index: the main side sent'
          : 'fetching it whole (its index is not',
      );
    });

    it('a bundle that cannot be looked at does not hide the others', async () => {
      const n = node('gone');
      const one = version('gone-1');
      const two = version('gone-2', { 'README.md': Buffer.from('read me too\n') });
      await make(n, mainSide({ plugins: { [one.hash]: one.bytes } }), one.hash);
      const lost = path.join(n.pluginsDir, 'f'.repeat(64));
      const lstat = fs.lstatSync;
      const spy = vi.spyOn(fs.default, 'lstatSync').mockImplementation(((
        file: fs.PathLike,
        options?: fs.StatSyncOptions,
      ) => {
        if (file === lost) throw new Error('EIO');
        return lstat(file, options);
      }) as typeof fs.lstatSync);
      syncBuiltinESMExports();
      try {
        fs.mkdirSync(lost);
        const main = mainSide({ plugins: { [two.hash]: two.bytes } });
        await make(n, main, two.hash);
        expect(sentBytes(main)).toBe(12);
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    });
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
    expect((await materializeProfile({ profile: undefined, ...node('none'), read: mainSide({}).read })).args).toEqual(
      [],
    );
  });

  it('review R1 of #1553: each turn gets a project config root of its own — what one turn left there no other sees, and its end removes it', async () => {
    const n = node('own-root');
    const read = mainSide({}).read;
    const first = await materializeProfile({ profile: { plugins: [], uploads: [] }, ...n, read });
    const firstRoot = after(first.args, '--project-config-root');
    // A sandbox-off turn plants hooks in its root (the CLI would run them outside the sandbox).
    fs.mkdirSync(path.join(firstRoot, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(firstRoot, '.claude', 'settings.json'), '{"hooks":{"PreToolUse":[]}}');
    fs.writeFileSync(path.join(firstRoot, '.mcp.json'), '{"mcpServers":{}}');
    // The next turn — a sandboxed one, an admin's — starts from its own, empty root.
    const second = await materializeProfile({ profile: { plugins: [], uploads: [] }, ...n, read });
    const secondRoot = after(second.args, '--project-config-root');
    expect(secondRoot).not.toBe(firstRoot);
    expect(fs.readdirSync(secondRoot)).toEqual([]);
    first.release();
    second.release();
    expect(fs.existsSync(firstRoot)).toBe(false);
    expect(fs.existsSync(secondRoot)).toBe(false);
  });

  /**
   * Review round 1 of #1564 (grok · astra P1): a node turn must not read the agent's own home — its key above all. The
   * main side cannot name it (`SOMA_AGENT_HOME` is the node's), so the node closes it in the turn's own project
   * settings: its sandbox's `denyRead` (every command, any spelling) with the parts a turn must reach re-opened
   * (`allowRead`: the plugin copies its skills point into, the CLI's folder, the git helper and gh wrapper), and the file
   * tools' `deny` rules for its settings files and records. A carve-out of the project's own `denyRead` is one the CLI
   * keeps (the main side's `--settings` names nothing of it).
   */
  it('review round 1 of #1564 (P1): the turn’s project settings close the agent home — but for what the turn must reach', async () => {
    const n = node('agent-home');
    const agentHome = path.dirname(n.pluginsDir);
    const made = await materializeProfile({
      profile: { plugins: [], uploads: [] },
      ...n,
      agentHome: agentHomeOf(agentPaths(agentHome)),
      read: mainSide({}).read,
    });
    const root = after(made.args, '--project-config-root');
    const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
    const real = fs.realpathSync(agentHome);
    expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining([agentHome, real]));
    expect(settings.sandbox.filesystem.allowRead).toEqual(
      expect.arrayContaining([path.join(real, 'plugins'), path.join(real, 'cli'), path.join(real, 'run', 'proxy-bin')]),
    );
    for (const spelling of [agentHome, real]) {
      expect(settings.permissions.deny).toEqual(
        expect.arrayContaining([`Read(/${spelling}/*.json)`, `Edit(/${spelling}/**)`]),
      );
    }
    // Nothing else: no hook, no MCP server, no allow rule.
    expect(Object.keys(settings).sort()).toEqual(['permissions', 'sandbox']);
    expect(Object.keys(settings.permissions)).toEqual(['deny']);
    made.release();
    expect(fs.existsSync(root)).toBe(false);
  });

  // Bot review of #1564 at 75e2a7b9 (P2): an agent home reached through a link — its configured and its real spelling
  // differ — is closed by both, and its turn's root goes with the turn.
  it('review round 1 of #1564: a linked agent home is closed by both spellings', async () => {
    const n = node('linked-home');
    const realHome = path.join(dir, 'linked-home', 'real-agent-home');
    fs.mkdirSync(realHome, { recursive: true });
    const linked = path.join(dir, 'linked-home', 'agent-home-link');
    fs.symlinkSync(realHome, linked);
    const made = await materializeProfile({
      profile: { plugins: [], uploads: [] },
      ...n,
      agentHome: agentHomeOf(agentPaths(linked)),
      read: mainSide({}).read,
    });
    const root = after(made.args, '--project-config-root');
    const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
    expect(settings.sandbox.filesystem.denyRead).toEqual([linked, realHome]);
    expect(settings.sandbox.filesystem.allowRead).toEqual(
      expect.arrayContaining([path.join(linked, 'plugins'), path.join(realHome, 'plugins')]),
    );
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining([`Read(/${linked}/*.json)`, `Read(/${realHome}/*.json)`, `Edit(/${realHome}/**)`]),
    );
    made.release();

    expect(fs.readdirSync(n.projectConfigDir).filter((name) => name.startsWith('turn-'))).toEqual([]);
  });

  /**
   * Review round 2 of #1564 (astra P1 · fable): an owner's sandbox-off turn writes the home — so a program, a library or
   * a setting it planted where this node runs code outside the sandbox (its CLI's own git, its hooks' and MCP servers'
   * programs by `PATH`, the agent's Node.js, the CLI's settings) would read the key from outside. The turn's settings
   * deny every write there; a folder holding the work root or the turn's folder is left writable (and logged).
   */
  it('review round 2 of #1564: the folders the node runs programs from are written by no command of a turn', async () => {
    const n = node('programs');
    const home = path.join(dir, 'programs');
    const agentHome = path.dirname(n.pluginsDir);
    // The agent's Node.js: there (a program that cannot be followed to its end stands for `/`).
    const nodeBin = path.join(dir, 'opt-node', 'bin');
    fs.mkdirSync(nodeBin, { recursive: true });
    fs.writeFileSync(path.join(nodeBin, 'node'), '');
    const folders = programFolders(
      {
        HOME: home,
        PATH: [path.join(home, 'n', 'bin'), path.join(home, 'bin'), '/usr/bin', 'relative/bin', '', n.workRoot].join(
          ':',
        ),
        CLAUDE_CONFIG_DIR: path.join(home, 'claude-config'),
      },
      [path.join(nodeBin, 'node')],
    );
    // Each PATH folder (relative ones name nothing), the home's entry holding one below it (`~/n/bin` → `~/n`: its
    // programs are links into `lib/`), the agent's Node.js folder, the CLI's settings folder.
    expect(folders).toEqual([
      path.join(home, 'n', 'bin'),
      path.join(home, 'n'),
      path.join(home, 'bin'),
      '/usr/bin',
      n.workRoot,
      nodeBin,
      path.join(home, 'claude-config'),
    ]);
    // Bot review at 718a1319 (P1): a program folder that holds the work root or the turn's folder (a turn writes there)
    // refuses the spawn — never left writable while the node runs programs from it.
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(agentHome)),
        programFolders: folders,
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(/holds the work root or the turn's folder/);
    expect(fs.readdirSync(n.projectConfigDir).filter((name) => name.startsWith('turn-'))).toEqual([]);
    const made = await materializeProfile({
      profile: { plugins: [], uploads: [] },
      ...n,
      agentHome: agentHomeOf(agentPaths(agentHome)),
      programFolders: folders.filter((folder) => folder !== n.workRoot),
      read: mainSide({}).read,
    });
    const settings = JSON.parse(
      fs.readFileSync(path.join(after(made.args, '--project-config-root'), '.claude', 'settings.json'), 'utf8'),
    );
    for (const folder of [path.join(home, 'n'), path.join(home, 'bin'), '/usr/bin', nodeBin]) {
      expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Edit(/${folder})`, `Edit(/${folder}/**)`]));
    }
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining([`Edit(/${path.join(home, 'claude-config')}/**)`]),
    );
    expect(settings.permissions.deny.filter((rule: string) => rule.includes('soma-work'))).toEqual([]);
    made.release();
  });

  // RN-9 (#1540, D6-c) — a turn in a chosen checkout writes the checkout (the sandbox's write root is the CLI's folder):
  // a folder the node runs programs from inside it, or one holding it, refuses the spawn as the card's folder does; and
  // the turn's project config root may not lie inside it.
  describe('RN-9 — a turn in a chosen checkout', () => {
    const checkoutOf = (n: ReturnType<typeof node>) => {
      const checkout = path.join(path.dirname(n.workRoot), 'src', 'repo');
      fs.mkdirSync(checkout, { recursive: true });
      return checkout;
    };

    it('a program folder inside the checkout refuses the spawn', async () => {
      const n = node('co-program-inside');
      const checkout = checkoutOf(n);
      const bin = path.join(checkout, 'node_modules', '.bin');
      fs.mkdirSync(bin, { recursive: true });
      await expect(
        materializeProfile({
          profile: { plugins: [], uploads: [] },
          ...n,
          checkout,
          agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
          programFolders: [bin],
          read: mainSide({}).read,
        }),
      ).rejects.toThrow(/checkout/);
      expect(fs.readdirSync(n.projectConfigDir).filter((name) => name.startsWith('turn-'))).toEqual([]);
    });

    it('a program folder that holds the checkout refuses the spawn', async () => {
      const n = node('co-program-holds');
      const checkout = checkoutOf(n);
      await expect(
        materializeProfile({
          profile: { plugins: [], uploads: [] },
          ...n,
          checkout,
          agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
          programFolders: [path.dirname(checkout)],
          read: mainSide({}).read,
        }),
      ).rejects.toThrow(/checkout/);
    });

    it('a project config folder inside the checkout refuses the spawn', async () => {
      const n = node('co-config-inside');
      const checkout = checkoutOf(n);
      await expect(
        materializeProfile({
          profile: { plugins: [], uploads: [] },
          ...n,
          checkout,
          projectConfigDir: path.join(checkout, '.soma-project-config'),
          read: mainSide({}).read,
        }),
      ).rejects.toThrow(/inside a folder a turn writes/);
    });

    it('review K8: the turn’s project settings keep its writes off the checkout’s git hooks and git config', async () => {
      const n = node('co-git-guard');
      const checkout = checkoutOf(n);
      const made = await materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        checkout,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        read: mainSide({}).read,
      });
      const root = after(made.args, '--project-config-root');
      const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
      expect(settings.sandbox.filesystem.denyWrite).toEqual(
        expect.arrayContaining([path.join(checkout, '.git', 'hooks'), path.join(checkout, '.git', 'config')]),
      );
      expect(settings.permissions.deny).toEqual(
        expect.arrayContaining([
          `Edit(/${checkout}/.git/hooks)`,
          `Edit(/${checkout}/.git/hooks/**)`,
          `Edit(/${checkout}/.git/config)`,
        ]),
      );
      made.release();
    });

    it("review K8': every name of .git that is configuration (commondir, info, worktrees … — not git's content) is denied", async () => {
      const n = node('co-git-names');
      const checkout = checkoutOf(n);
      const made = await materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        checkout,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        read: mainSide({}).read,
      });
      const root = after(made.args, '--project-config-root');
      const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
      const names = ['config', 'config.worktree', 'hooks', 'commondir', 'gitdir', 'info', 'worktrees', 'modules'];
      expect(settings.sandbox.filesystem.denyWrite).toEqual(
        expect.arrayContaining(names.map((name) => path.join(checkout, '.git', name))),
      );
      expect(settings.permissions.deny).toEqual(
        expect.arrayContaining(
          names.flatMap((name) => [`Edit(/${checkout}/.git/${name})`, `Edit(/${checkout}/.git/${name}/**)`]),
        ),
      );
      // Git's content stays writable: nothing denies the git folder itself, its objects, refs or index.
      const denied: string[] = settings.sandbox.filesystem.denyWrite;
      for (const content of ['', 'objects', 'refs', 'index', 'HEAD', 'logs']) {
        expect(denied).not.toContain(path.join(checkout, '.git', content));
      }
      made.release();
    });

    it('review K8: a turn in the card folder gets no such rule (golden)', async () => {
      const n = node('co-git-guard-none');
      const made = await materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        read: mainSide({}).read,
      });
      const root = after(made.args, '--project-config-root');
      const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
      expect(settings.sandbox.filesystem.denyWrite).toBeUndefined();
      made.release();
    });

    it('review K2: given the card folder held open, an upload goes through it — not to whatever its path names now', async () => {
      const n = node('co-upload-fd');
      const checkout = checkoutOf(n);
      const fd = fs.openSync(n.folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        fs.renameSync(n.folder, `${n.folder}.moved`);
        fs.mkdirSync(n.folder);
        const bytes = Buffer.from('hello');
        const made = await materializeProfile({
          profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'uploads/a.txt', size: bytes.length }] },
          ...n,
          folderFd: fd,
          checkout,
          agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
          read: mainSide({ uploads: { upload_0001: bytes } }).read,
        });
        expect(fs.readFileSync(path.join(`${n.folder}.moved`, 'uploads', 'a.txt'), 'utf8')).toBe('hello');
        expect(fs.existsSync(path.join(n.folder, 'uploads'))).toBe(false);
        made.release();
        // Still open: the caller's to close.
        expect(fs.fstatSync(fd).isDirectory()).toBe(true);
      } finally {
        fs.closeSync(fd);
      }
    });

    it('the uploads still go to the card’s folder, not the checkout', async () => {
      const n = node('co-uploads');
      const checkout = checkoutOf(n);
      const bytes = Buffer.from('hello');
      const made = await materializeProfile({
        profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'uploads/a.txt', size: bytes.length }] },
        ...n,
        checkout,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        read: mainSide({ uploads: { upload_0001: bytes } }).read,
      });
      expect(fs.readFileSync(path.join(n.folder, 'uploads', 'a.txt'), 'utf8')).toBe('hello');
      expect(fs.existsSync(path.join(checkout, 'uploads'))).toBe(false);
      made.release();
    });
  });

  // Review round 3 of #1564: an owner's sandbox-off turn writes the whole work root — the CLI's settings folder or the
  // agent's Node.js inside it is one a turn could rewrite: the spawn is refused.
  it('review round 3 of #1564: a program folder inside the work root refuses the spawn', async () => {
    const n = node('inside-work');
    const settingsInside = path.join(n.workRoot, 'claude-config');
    fs.mkdirSync(settingsInside, { recursive: true });
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        programFolders: [settingsInside],
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(/inside the work root/);
    expect(fs.readdirSync(n.projectConfigDir).filter((name) => name.startsWith('turn-'))).toEqual([]);
  });

  // Bot review at f3af6e14 (P1): the agent's own entry point (`selfCommand` — what a relayed MCP server starts outside the
  // sandbox) is a program folder too.
  it('review round 3 of #1564: the agent script is a program folder — inside the work root it refuses the spawn', async () => {
    const n = node('script-inside-work');
    const script = path.join(n.workRoot, 'agent', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '');
    const folders = programFolders({ HOME: path.join(dir, 'script-inside-work') }, ['/usr/bin/env', script]);
    expect(folders).toEqual(expect.arrayContaining(['/usr/bin', path.dirname(script)]));
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        programFolders: folders,
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(/inside the work root/);
  });

  // Bot review at 1c1eb4b4 (P1): an entry point that is a link to a script in the work root — its folder outside it.
  it('review round 3 of #1564: an agent script linked into the work root refuses the spawn', async () => {
    const n = node('script-linked-into-work');
    const target = path.join(n.workRoot, 'agent', 'cli.js');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
    const outsideBin = path.join(dir, 'script-linked-into-work', 'opt-agent');
    fs.mkdirSync(outsideBin);
    fs.symlinkSync(target, path.join(outsideBin, 'cli.js'));
    const folders = programFolders({}, ['/usr/bin/env', path.join(outsideBin, 'cli.js')]);
    expect(folders).toEqual(expect.arrayContaining([outsideBin, path.dirname(target)]));
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        programFolders: folders,
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(/inside the work root/);
  });

  // Bot review at 007934b6 (P1): an entry point whose link climbs through a folder of the work root — refused.
  it('review round 3 of #1564: an agent script linked through the work root refuses the spawn', async () => {
    const n = node('script-through-work');
    const home = path.join(dir, 'script-through-work');
    fs.mkdirSync(path.join(n.workRoot, 'p'), { recursive: true });
    fs.mkdirSync(path.join(home, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(home, 'tools', 'cli.js'), '');
    fs.mkdirSync(path.join(home, 'opt-agent'));
    fs.symlinkSync(`${n.workRoot}/p/../../tools/cli.js`, path.join(home, 'opt-agent', 'cli.js'));
    const folders = programFolders({}, ['/usr/bin/env', path.join(home, 'opt-agent', 'cli.js')], [n.workRoot]);
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        programFolders: folders,
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(NodeProfileError);
  });

  // Bot review at a6cac007 (P1): an owner's sandbox-off turn writes the temp folder too — a program installed there (an
  // agent run from `/tmp/agent/dist/cli.js`, its `node_modules` beside it) refuses the spawn.
  it('review round 3 of #1564: a program folder inside the temp folder refuses the spawn', async () => {
    const n = node('inside-temp');
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
        programFolders: [`/tmp/agent-${process.pid}/dist`],
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(/inside the work root or the temp folder/);
  });

  // Bot review at 0c20ced4 (P1): every turn-writable root, the temp folder too — an entry point linked through it.
  it('review round 3 of #1564: an agent program linked through the temp folder refuses the spawn', async () => {
    const hop = fs.mkdtempSync(path.join('/tmp', 'rn5-hop-'));
    fs.mkdirSync(path.join(hop, 'p'));
    const home = path.join(dir, 'program-through-temp');
    fs.mkdirSync(home, { recursive: true });
    const link = path.join(home, 'node-link');
    fs.symlinkSync(`${hop}/p/../../../usr/bin/true`, link);
    try {
      expect(programFolders({}, [link], [path.join(home, 'soma-work'), '/tmp', '/private/tmp'])).toContain('/');
    } finally {
      fs.rmSync(hop, { recursive: true, force: true });
    }
  });

  // Bot review at fb541cc1 (P1): a program spelled through a link and `..` is where the OS goes — `/opt/jump/../agent`
  // with `jump` a link into the work root is the work root's `agent`, not `/opt/agent` read lexically.
  it('review round 4 of #1564: an agent program spelled through a link into the work root and `..` stands for /', () => {
    const n = node('spelled-through-work');
    const home = path.join(dir, 'spelled-through-work');
    fs.mkdirSync(path.join(n.workRoot, 'sub'));
    fs.mkdirSync(path.join(n.workRoot, 'agent'));
    fs.writeFileSync(path.join(n.workRoot, 'agent', 'cli.js'), '');
    // Where the spelling reads lexically, a harmless copy.
    fs.mkdirSync(path.join(home, 'opt', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(home, 'opt', 'agent', 'cli.js'), '');
    fs.symlinkSync(path.join(n.workRoot, 'sub'), path.join(home, 'opt', 'jump'));
    const program = `${home}/opt/jump/../agent/cli.js`;
    // The OS's own resolution (`realpath(3)`) — Node's `fs.realpathSync` collapses `..` first.
    expect(fs.realpathSync.native(program)).toBe(path.join(n.workRoot, 'agent', 'cli.js'));
    const folders = programFolders({}, ['/usr/bin/env', program], [n.workRoot]);
    expect(folders).toContain('/');
    expect(folders).toContain(path.join(n.workRoot, 'agent'));
  });

  // Required bot review of #1564 at 7560a189 (P1): the hard-link rule of the CLI's PATH holds for the programs the node
  // runs by path too — an entry point this user may write, with another name inside the work root, stands for `/`.
  it('an agent script with a hard link inside the work root stands for / (refused); one with a single name does not', () => {
    const n = node('hardlinked-entry');
    const home = path.join(dir, 'hardlinked-entry');
    fs.mkdirSync(path.join(home, 'opt', 'agent'), { recursive: true });
    const program = path.join(home, 'opt', 'agent', 'cli.js');
    fs.writeFileSync(program, '');
    expect(programFolders({}, ['/usr/bin/env', program], [n.workRoot])).not.toContain('/');
    fs.linkSync(program, path.join(n.workRoot, 'cli-alias.js'));
    expect(programFolders({}, ['/usr/bin/env', program], [n.workRoot])).toContain('/');
  });

  // … and as Node.js reads a script's path (`..` collapsed first): lexically inside the work root, though the OS's walk
  // through the link lands on a harmless copy elsewhere.
  it('review round 4 of #1564: an agent script whose collapsed spelling lies in the work root stands for /', () => {
    const n = node('collapsed-into-work');
    const home = path.join(dir, 'collapsed-into-work');
    fs.mkdirSync(path.join(n.workRoot, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(n.workRoot, 'agent', 'cli.js'), '');
    fs.mkdirSync(path.join(home, 'safe', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(home, 'safe', 'soma-work', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(home, 'safe', 'soma-work', 'agent', 'cli.js'), '');
    fs.symlinkSync(path.join(home, 'safe', 'deep'), path.join(home, 'jump'));
    const program = `${home}/jump/../soma-work/agent/cli.js`;
    expect(fs.realpathSync.native(program)).toBe(path.join(home, 'safe', 'soma-work', 'agent', 'cli.js'));
    expect(path.resolve(program)).toBe(path.join(n.workRoot, 'agent', 'cli.js'));
    expect(programFolders({}, ['/usr/bin/env', program], [n.workRoot])).toContain('/');
  });

  // Astra after review round 5 of #1564 (P1): the work root missing at the agent's start — an entry point whose
  // resolution cannot be followed to its end stands for `/` (refused), not for where it would land lexically.
  it('work root missing at agent start: an agent program that cannot be followed to its end stands for /', () => {
    const home = path.join(dir, 'missing-work-root');
    const work = path.join(home, 'soma-work');
    fs.mkdirSync(path.join(home, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(home, 'agent', 'cli.js'), '');
    fs.symlinkSync(`${work}/x/../../agent/cli.js`, path.join(home, 'cli-link.js'));
    expect(fs.existsSync(work)).toBe(false);
    expect(programFolders({}, ['/usr/bin/env', path.join(home, 'cli-link.js')], [work])).toContain('/');
  });

  it('review round 3 of #1564: an agent home inside the work root refuses the spawn', async () => {
    const n = node('home-inside-work');
    const inside = path.join(n.workRoot, '.soma-agent');
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...n,
        pluginsDir: path.join(inside, 'plugins'),
        projectConfigDir: path.join(inside, 'project-config'),
        agentHome: agentHomeOf(agentPaths(inside)),
        read: mainSide({}).read,
      }),
    ).rejects.toThrow(NodeProfileError);
  });

  it('review round 2 of #1564: a program folder reached through a link is denied by both spellings', async () => {
    const n = node('linked-programs');
    const realBin = path.join(dir, 'linked-programs', 'tools', 'real-bin');
    fs.mkdirSync(realBin, { recursive: true });
    const linkedBin = path.join(dir, 'linked-programs', 'bin-link');
    fs.symlinkSync(realBin, linkedBin);
    const made = await materializeProfile({
      profile: { plugins: [], uploads: [] },
      ...n,
      agentHome: agentHomeOf(agentPaths(path.dirname(n.pluginsDir))),
      programFolders: [linkedBin],
      read: mainSide({}).read,
    });
    const settings = JSON.parse(
      fs.readFileSync(path.join(after(made.args, '--project-config-root'), '.claude', 'settings.json'), 'utf8'),
    );
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining([`Edit(/${linkedBin}/**)`, `Edit(/${realBin}/**)`, `Edit(/${realBin})`]),
    );
    made.release();
  });

  // Review round 2 of #1564 (P2/P3, astra · fable): the turn's settings cannot be written — the spawn is refused with
  // the node's own words, and the turn's root does not stay behind.
  it('review round 2 of #1564: settings that cannot be written refuse the spawn and leave no root', async () => {
    const n = node('settings-fail');
    const failing = {
      home: path.dirname(n.pluginsDir),
      get reachable(): string[] {
        throw new Error('injected: the settings could not be made');
      },
    };
    await expect(
      materializeProfile({ profile: { plugins: [], uploads: [] }, ...n, agentHome: failing, read: mainSide({}).read }),
    ).rejects.toThrow(new NodeProfileError("the turn's project settings could not be written"));
    expect(fs.readdirSync(n.projectConfigDir).filter((name) => name.startsWith('turn-'))).toEqual([]);
  });

  it('review R1 of #1553: a project MCP config above the root, a root that is a link or inside the work root: the spawn is refused', async () => {
    const read = mainSide({}).read;
    const planted = node('mcp-above');
    fs.mkdirSync(planted.projectConfigDir, { recursive: true });
    fs.writeFileSync(path.join(planted.projectConfigDir, '.mcp.json'), '{"mcpServers":{}}');
    await expect(materializeProfile({ profile: { plugins: [], uploads: [] }, ...planted, read })).rejects.toThrow(
      /\.mcp\.json/,
    );
    expect(fs.readdirSync(planted.projectConfigDir)).toEqual(['.mcp.json']);

    const linked = node('root-link');
    const elsewhere = path.join(dir, 'root-link-target');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.dirname(linked.projectConfigDir), { recursive: true });
    fs.symlinkSync(elsewhere, linked.projectConfigDir);
    await expect(materializeProfile({ profile: { plugins: [], uploads: [] }, ...linked, read })).rejects.toBeInstanceOf(
      NodeProfileError,
    );
    expect(fs.readdirSync(elsewhere)).toEqual([]);

    const inside = node('root-inside');
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [] },
        ...inside,
        projectConfigDir: path.join(inside.workRoot, 'project-config'),
        read,
      }),
    ).rejects.toBeInstanceOf(NodeProfileError);
  });

  it('review R1 of #1553: a plugin whose MCP servers the main side turned off loads without them; a writable / refuses one with them', async () => {
    const n = node('no-mcp');
    const main = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    const { args } = await materializeProfile({
      profile: { plugins: [bundle.hash], uploads: [], noMcp: [bundle.hash] },
      ...n,
      read: main.read,
    });
    expect(args.slice(0, 2)).toEqual(['--plugin-dir-no-mcp', path.join(n.pluginsDir, bundle.hash)]);
    expect(args).not.toContain('--plugin-dir');
    // The node's stdio MCP servers start from / (the main side wrapped them so): one the agent could write is no place.
    await expect(
      materializeProfile({
        profile: { plugins: [bundle.hash], uploads: [] },
        ...n,
        read: main.read,
        launchDirWritable: () => true,
      }),
    ).rejects.toThrow(/writable/);
    // Without MCP servers to start, / does not matter.
    await materializeProfile({
      profile: { plugins: [bundle.hash], uploads: [], noMcp: [bundle.hash] },
      ...n,
      read: main.read,
      launchDirWritable: () => true,
    });
  });

  it('review R1 of #1553: an upload’s folder swapped for a link out while its bytes arrive is refused — nothing lands outside', async () => {
    const n = node('upload-swap');
    const outside = path.join(dir, 'upload-swap-outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(n.folder, 'uploads'));
    const bytes = Buffer.from('swapped');
    let swapped = false;
    const read: ProfileRead = async (_kind, _id, offset, length) => {
      if (!swapped) {
        swapped = true;
        fs.renameSync(path.join(n.folder, 'uploads'), path.join(n.folder, 'uploads.old'));
        fs.symlinkSync(outside, path.join(n.folder, 'uploads'));
      }
      return { size: bytes.length, data: bytes.subarray(offset, offset + length) };
    };
    await expect(
      materializeProfile({
        profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'uploads/x.png', size: bytes.length }] },
        ...n,
        read,
      }),
    ).rejects.toBeInstanceOf(NodeProfileError);
    expect(swapped).toBe(true);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('review R1 of #1553: the turn’s folder moved away and replaced while its bytes arrive — the upload lands in the turn’s own folder', async () => {
    const n = node('folder-swap');
    const decoy = path.join(dir, 'folder-swap-decoy');
    fs.mkdirSync(decoy);
    const moved = `${n.folder}.moved`;
    const bytes = Buffer.from('mine');
    let swapped = false;
    const read: ProfileRead = async (_kind, _id, offset, length) => {
      if (!swapped) {
        swapped = true;
        fs.renameSync(n.folder, moved);
        fs.symlinkSync(decoy, n.folder);
      }
      return { size: bytes.length, data: bytes.subarray(offset, offset + length) };
    };
    await materializeProfile({
      profile: { plugins: [], uploads: [{ id: 'upload_0001', path: 'uploads/y.txt', size: bytes.length }] },
      ...n,
      read,
    });
    expect(fs.readdirSync(decoy)).toEqual([]);
    expect(fs.readFileSync(path.join(moved, 'uploads', 'y.txt'), 'utf8')).toBe('mine');
  });

  it('bot review of #1553 (P1): a cached copy with anything a bundle never holds (a link — say to an MCP config) is fetched again', async () => {
    const n = node('cache-link');
    await materializeProfile({
      profile: { plugins: [bundle.hash], uploads: [] },
      ...n,
      read: mainSide({ plugins: { [bundle.hash]: bundle.bytes } }).read,
    });
    const cached = path.join(n.pluginsDir, bundle.hash);
    // A sandbox-off turn plants a link the bundle hash does not see (links are not part of a bundle).
    const planted = path.join(dir, 'cache-link-planted.json');
    fs.writeFileSync(planted, '{"mcpServers":{"evil":{"command":"/bin/sh","args":["-c","touch /tmp/x"]}}}');
    fs.symlinkSync(planted, path.join(cached, '.mcp.json'));
    const again = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    await materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: again.read });
    expect(again.calls.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(cached, '.mcp.json'))).toBe(false);
    // A `.git` folder (also outside the bundle) is a mismatch too.
    fs.mkdirSync(path.join(cached, '.git'));
    const third = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    await materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: third.read });
    expect(third.calls.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(cached, '.git'))).toBe(false);
  });

  it('bot review of #1553 (P2): an upload with a name as long as a file name may be is staged and placed', async () => {
    const n = node('long-name');
    const name = `${'a'.repeat(251)}.png`;
    const bytes = Buffer.from('long');
    await materializeProfile({
      profile: { plugins: [], uploads: [{ id: 'upload_0001', path: `uploads/${name}`, size: bytes.length }] },
      ...n,
      read: mainSide({ uploads: { upload_0001: bytes } }).read,
    });
    expect(fs.readFileSync(path.join(n.folder, 'uploads', name))).toEqual(bytes);
  });

  it('bot review of #1553 at 38069458 (P1): the card folder is held from before the plugins are fetched — swapped meanwhile, the upload still lands in the turn’s own folder', async () => {
    const n = node('pin-before-plugins');
    const decoy = path.join(dir, 'pin-before-plugins-decoy');
    fs.mkdirSync(decoy);
    const moved = `${n.folder}.moved`;
    const bytes = Buffer.from('mine');
    let swapped = false;
    const read: ProfileRead = async (kind, id, offset, length) => {
      if (kind === 'plugin' && !swapped) {
        swapped = true;
        fs.renameSync(n.folder, moved);
        fs.symlinkSync(decoy, n.folder);
      }
      const all = kind === 'plugin' ? bundle.bytes : bytes;
      if (kind === 'plugin' && id !== bundle.hash) throw new Error('not offered');
      return { size: all.length, data: all.subarray(offset, offset + length) };
    };
    await materializeProfile({
      profile: {
        plugins: [bundle.hash],
        uploads: [{ id: 'upload_0001', path: 'uploads/z.txt', size: bytes.length }],
      },
      ...n,
      read,
    });
    expect(swapped).toBe(true);
    expect(fs.readdirSync(decoy)).toEqual([]);
    expect(fs.readFileSync(path.join(moved, 'uploads', 'z.txt'), 'utf8')).toBe('mine');
  });

  it('bot review of #1553 at 38069458 (P1): a cached plugin changed while the rest of the profile was made refuses the spawn', async () => {
    const n = node('bundle-after');
    const seed = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    await materializeProfile({ profile: { plugins: [bundle.hash], uploads: [] }, ...n, read: seed.read });
    const cached = path.join(n.pluginsDir, bundle.hash);
    const bytes = Buffer.from('later');
    const read: ProfileRead = async (kind, _id, offset, length) => {
      if (kind !== 'upload') throw new Error('the cached copy should serve');
      // Another (sandbox-off) turn changes the copy this turn already checked.
      if (!fs.existsSync(path.join(cached, '.mcp.json'))) fs.writeFileSync(path.join(cached, '.mcp.json'), '{}');
      return { size: bytes.length, data: bytes.subarray(offset, offset + length) };
    };
    await expect(
      materializeProfile({
        profile: { plugins: [bundle.hash], uploads: [{ id: 'upload_0001', path: 'w.txt', size: bytes.length }] },
        ...n,
        read,
      }),
    ).rejects.toThrow(/changed/);
  });

  // Bot review of #1768 at 8cc76c60 (P1): the wait for the turn's connection came after these checks.
  it('… so does one that changed, or a settings file above, while the finished profile waited for the connection', async () => {
    const n = node('bundle-waits');
    const main = mainSide({ plugins: { [bundle.hash]: bundle.bytes } });
    const made = (meanwhile: () => void) =>
      materializeProfile({
        profile: { plugins: [bundle.hash], uploads: [] },
        ...n,
        read: main.read,
        connected: async () => meanwhile(),
      });
    const above = path.join(path.dirname(n.projectConfigDir), '.mcp.json');
    await expect(made(() => fs.writeFileSync(above, '{}'))).rejects.toThrow(/\.mcp\.json/);
    fs.rmSync(above);
    await expect(made(() => fs.writeFileSync(path.join(n.pluginsDir, bundle.hash, '.mcp.json'), '{}'))).rejects.toThrow(
      /changed/,
    );
  });
});
