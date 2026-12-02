/**
 * The node's Claude Code CLI cache (#1528, .prd/42 §8 "CLI 버전을 받지 못함 · 체크섬 불일치"): the main side names the
 * SDK version it runs and the CLI version that SDK pins; the node keeps `cli/<sdkVersion>/claude`, fetched from the npm
 * registry as the SDK's own platform package. A tarball whose sha512 is not the registry's `dist.integrity` is refused
 * and deleted; a binary whose `--version` is not the asked CLI version is refused and deleted; many asks at once fetch
 * once. A fake registry stands in for npm.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { writeFakeClaude } from '../__fixtures__/fake-cli';
import { type FakeRegistry, type PackedCli, packCli, startFakeRegistry } from '../__fixtures__/fake-registry';
import { CliCacheError, createCliCache, installLocalCli, platformPackageName } from '../cli-cache';

const PKG = '@anthropic-ai/claude-agent-sdk-darwin-arm64';
let work: string;
let registry: FakeRegistry;
let good: PackedCli;
let wrongVersion: PackedCli;
let other: PackedCli;
const cacheDirs: string[] = [];

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-cli-cache-')));
  good = packCli(work, writeFakeClaude(path.join(work, 'good'), '2.9.1'), PKG, '9.9.1');
  wrongVersion = packCli(work, writeFakeClaude(path.join(work, 'wrong'), '2.9.0'), PKG, '9.9.3');
  other = packCli(work, writeFakeClaude(path.join(work, 'other'), '2.9.4'), PKG, '9.9.4');
  registry = await startFakeRegistry({ tarballDelayMs: 50 });
  registry.publish(PKG, '9.9.1', good);
  // The document claims another tarball's digest: what arrives is not what the registry vouched for.
  registry.publish(PKG, '9.9.2', good, { integrity: other.integrity });
  registry.publish(PKG, '9.9.3', wrongVersion);
  registry.publish(PKG, '9.9.4', other);
});

afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of cacheDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function cache(dir = fs.mkdtempSync(path.join(work, 'cache-'))) {
  cacheDirs.push(dir);
  return { dir, cache: createCliCache({ dir, registry: registry.url, platform: 'darwin', arch: 'arm64' }) };
}

/** Everything under `dir`, relative — to prove a refused download leaves nothing behind. */
function tree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String).sort();
}

// Each case writes and runs fresh executables, which a busy machine (or a malware scan of new binaries) slows.
describe('CLI cache', { timeout: 30_000 }, () => {
  it('names the SDK platform package for macOS and Linux on arm64 and x64, and nothing else', () => {
    expect(platformPackageName('darwin', 'arm64')).toBe('@anthropic-ai/claude-agent-sdk-darwin-arm64');
    expect(platformPackageName('darwin', 'x64')).toBe('@anthropic-ai/claude-agent-sdk-darwin-x64');
    expect(platformPackageName('linux', 'arm64')).toBe('@anthropic-ai/claude-agent-sdk-linux-arm64');
    expect(platformPackageName('linux', 'x64')).toBe('@anthropic-ai/claude-agent-sdk-linux-x64');
    expect(() => platformPackageName('win32', 'x64')).toThrow(CliCacheError);
    expect(() => platformPackageName('darwin', 'ia32')).toThrow(CliCacheError);
  });

  it('fetches, verifies and keeps cli/<sdkVersion>/claude, then answers from the cache', async () => {
    const { dir, cache: first } = cache();
    const binary = await first.resolve('9.9.1', '2.9.1');
    expect(binary).toBe(path.join(dir, '9.9.1', 'claude'));
    expect(fs.statSync(binary).mode & 0o777).toBe(0o755);
    expect(registry.requests).toContain('/@anthropic-ai%2fclaude-agent-sdk-darwin-arm64/9.9.1');
    expect(first.cached()).toEqual([{ sdkVersion: '9.9.1', cliVersion: '2.9.1' }]);
    // Only the binary is kept (no tarball, no staging folder).
    expect(tree(dir).filter((entry) => !entry.startsWith('9.9.1'))).toEqual([]);

    const before = registry.tarballRequests();
    const again = createCliCache({ dir, registry: registry.url, platform: 'darwin', arch: 'arm64' });
    await expect(again.resolve('9.9.1', '2.9.1')).resolves.toBe(binary);
    expect(registry.tarballRequests()).toBe(before);
  });

  it('refuses and deletes a tarball whose sha512 is not the registry integrity', async () => {
    const { dir, cache: c } = cache();
    const error = await c.resolve('9.9.2', '2.9.1').catch((e) => e);
    expect(error).toBeInstanceOf(CliCacheError);
    expect(error.code).toBe('integrity');
    expect(tree(dir)).toEqual([]);
    expect(c.cached()).toEqual([]);
  });

  it('refuses and deletes a binary whose --version is not the asked CLI version', async () => {
    const { dir, cache: c } = cache();
    const error = await c.resolve('9.9.3', '2.9.1').catch((e) => e);
    expect(error).toBeInstanceOf(CliCacheError);
    expect(error.code).toBe('version');
    expect(tree(dir)).toEqual([]);
  });

  it('replaces a cached binary that reports another version than asked (and refuses if the registry has no better)', async () => {
    const { dir, cache: c } = cache();
    await c.resolve('9.9.4', '2.9.4');
    const before = registry.tarballRequests();
    const error = await c.resolve('9.9.4', '2.9.5').catch((e) => e);
    expect(error).toBeInstanceOf(CliCacheError);
    expect(error.code).toBe('version');
    // It fetched again rather than refusing from the cache forever; what it got was no better, so nothing is kept.
    expect(registry.tarballRequests()).toBe(before + 1);
    expect(tree(dir)).toEqual([]);
  });

  it('keeps the sha256 of the binary it verified in a manifest beside it', async () => {
    const { dir, cache: c } = cache();
    const binary = await c.resolve('9.9.1', '2.9.1');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, '9.9.1', 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({
      sdkVersion: '9.9.1',
      cliVersion: '2.9.1',
      package: PKG,
      integrity: good.integrity,
      sha256: createHash('sha256').update(fs.readFileSync(binary)).digest('hex'),
    });
  });

  it('never runs a cached binary that is not the one it verified — not even for --version — and fetches it again', async () => {
    const { dir, cache: c } = cache();
    const binary = await c.resolve('9.9.1', '2.9.1');
    const original = fs.readFileSync(binary);
    const ran = path.join(dir, '..', `tampered-ran-${path.basename(dir)}`);
    // Same name, same reported version: only the digest tells it apart.
    fs.writeFileSync(binary, `#!/bin/sh\ntouch "${ran}"\necho "2.9.1 (Claude Code)"\n`, { mode: 0o755 });
    const before = registry.tarballRequests();
    for (const resolver of [c, createCliCache({ dir, registry: registry.url, platform: 'darwin', arch: 'arm64' })]) {
      fs.writeFileSync(binary, `#!/bin/sh\ntouch "${ran}"\necho "2.9.1 (Claude Code)"\n`, { mode: 0o755 });
      await expect(resolver.resolve('9.9.1', '2.9.1')).resolves.toBe(binary);
      expect(fs.existsSync(ran)).toBe(false);
      expect(fs.readFileSync(binary)).toEqual(original);
    }
    expect(registry.tarballRequests()).toBe(before + 2);
  });

  it('an entry without the agent’s manifest is not the agent’s: the lookup is refused and the folder left as it is', async () => {
    const { dir, cache: c } = cache();
    await c.resolve('9.9.1', '2.9.1');
    fs.rmSync(path.join(dir, '9.9.1', 'manifest.json'));
    const binary = fs.readFileSync(path.join(dir, '9.9.1', 'claude'));
    const before = registry.tarballRequests();
    const error = await createCliCache({ dir, registry: registry.url, platform: 'darwin', arch: 'arm64' })
      .resolve('9.9.1', '2.9.1')
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(CliCacheError);
    expect((error as Error).message).toMatch(/not the agent's/);
    expect(registry.tarballRequests()).toBe(before);
    expect(fs.readFileSync(path.join(dir, '9.9.1', 'claude'))).toEqual(binary);
  });

  it('adopts a local binary (an install bundle, a test) through the same manifest', async () => {
    const { dir } = cache();
    const local = writeFakeClaude(path.join(work, 'local-src'), '2.9.7');
    const installed = await installLocalCli({ dir, sdkVersion: '9.9.7', cliVersion: '2.9.7', source: local });
    expect(installed).toBe(path.join(dir, '9.9.7', 'claude'));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, '9.9.7', 'manifest.json'), 'utf8'));
    expect(manifest.sha256).toBe(createHash('sha256').update(fs.readFileSync(installed)).digest('hex'));
    const before = registry.requests.length;
    await expect(
      createCliCache({ dir, registry: registry.url, platform: 'darwin', arch: 'arm64' }).resolve('9.9.7', '2.9.7'),
    ).resolves.toBe(installed);
    expect(registry.requests.length).toBe(before);
    // A local binary that does not report the version it is installed as is refused.
    await expect(
      installLocalCli({ dir, sdkVersion: '9.9.8', cliVersion: '2.9.8', source: local }),
    ).rejects.toMatchObject({ code: 'version' });
    expect(fs.existsSync(path.join(dir, '9.9.8'))).toBe(false);
  });

  it('downloads once for many concurrent asks', async () => {
    const { dir, cache: c } = cache();
    const before = registry.tarballRequests();
    const paths = await Promise.all(Array.from({ length: 6 }, () => c.resolve('9.9.1', '2.9.1')));
    expect(new Set(paths)).toEqual(new Set([path.join(dir, '9.9.1', 'claude')]));
    expect(registry.tarballRequests() - before).toBe(1);
  });

  it('refuses a version that is not a version (a path), before asking anyone', async () => {
    const { dir, cache: c } = cache();
    const before = registry.requests.length;
    for (const [sdk, cli] of [
      ['../../bin', '2.9.1'],
      ['9.9.1/../..', '2.9.1'],
      ['9.9.1', '2.9.1 && rm -rf /'],
    ]) {
      const error = await c.resolve(sdk, cli).catch((e) => e);
      expect(error).toBeInstanceOf(CliCacheError);
      expect(error.code).toBe('invalid-version');
    }
    expect(registry.requests.length).toBe(before);
    expect(tree(dir)).toEqual([]);
  });

  it('reports a version the registry does not have, and asks again next time', async () => {
    const { cache: c } = cache();
    const error = await c.resolve('9.9.9', '2.9.9').catch((e) => e);
    expect(error).toBeInstanceOf(CliCacheError);
    expect(error.code).toBe('registry');
    const asked = registry.metadataRequests();
    await c.resolve('9.9.9', '2.9.9').catch(() => undefined);
    expect(registry.metadataRequests()).toBe(asked + 1);
  });

  it('only takes a tarball from the registry it asked (a document cannot point elsewhere)', async () => {
    const elsewhere = await startFakeRegistry();
    registry.publish(PKG, '9.9.5', good, { tarballOrigin: elsewhere.url });
    const { dir, cache: c } = cache();
    const error = await c.resolve('9.9.5', '2.9.1').catch((e) => e);
    const fetchedElsewhere = elsewhere.requests.length;
    await elsewhere.close();
    expect(error).toBeInstanceOf(CliCacheError);
    expect(error.code).toBe('registry');
    expect(fetchedElsewhere).toBe(0);
    expect(tree(dir)).toEqual([]);
  });

  it('accepts only an https registry, or plain http on this machine', () => {
    expect(() => createCliCache({ dir: work, registry: 'http://registry.example.com' })).toThrow(CliCacheError);
    expect(() => createCliCache({ dir: work, registry: 'https://registry.npmjs.org' })).not.toThrow();
    expect(() => createCliCache({ dir: work, registry: 'http://127.0.0.1:1' })).not.toThrow();
  });
});
