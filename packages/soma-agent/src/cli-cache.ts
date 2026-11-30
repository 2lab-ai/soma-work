/**
 * The node's Claude Code CLI cache (#1528, .prd/42 §1 · §8). The main side names the Agent SDK version it runs and the
 * CLI version that SDK pins; the node runs exactly that CLI, its own copy:
 *
 *   `<cache>/<sdkVersion>/claude` + `<cache>/<sdkVersion>/manifest.json` (package, versions, npm integrity, sha256)
 *
 * Missing → fetched from the npm registry as the SDK's own platform package
 * (`@anthropic-ai/claude-agent-sdk-<darwin|linux>-<arm64|x64>@<sdkVersion>`, the package the SDK itself installs):
 *
 *   1. the version document (`GET <registry>/<package>/<sdkVersion>`) names the tarball and its `dist.integrity`;
 *      the tarball must come from the same registry;
 *   2. the tarball is streamed to a staging folder while its sha512 is computed — a digest other than the document's
 *      is refused and everything staged is deleted;
 *   3. only `package/claude` is unpacked, its sha256 taken, and its `--version` must be the asked CLI version, or it is
 *      refused and deleted;
 *   4. the manifest is written beside it and the staging folder renamed into place (atomic), so the cache never holds
 *      a half-written binary.
 *
 * A cached binary is never run — not even for `--version` — before its sha256 is checked against its manifest (kept
 * per process while the file's identity and change time stay the same). A digest that differs, or a cached CLI of
 * another version than asked: the entry is deleted and fetched again. Only an entry the agent made (it has the agent's
 * manifest) is ever replaced or deleted: a `<cache>/<sdkVersion>` folder without one is someone else's, and the lookup
 * is refused with it left as it is. Concurrent asks for one SDK version are served one after the other, so one
 * download serves them all. `installLocalCli` adopts a binary from disk (an install bundle, a test) through the same
 * manifest. Versions are checked to a release format before
 * anything else: they become a URL and a folder name.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCliVersion } from '@soma/remote-node/control-frames';

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_MAX_TARBALL_BYTES = 1024 * 1024 * 1024;
const VERSION_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 30_000;
/** The file next to a cached binary: what it is and its sha256, checked before every run. */
const MANIFEST = 'manifest.json';

export interface CliManifest {
  readonly version: 1;
  /** The npm package it came from, or `local` for a binary adopted from disk. */
  readonly package: string;
  readonly sdkVersion: string;
  readonly cliVersion: string;
  /** The registry's `dist.integrity` of the tarball (absent for a local binary). */
  readonly integrity?: string;
  /** Hex sha256 of the binary. */
  readonly sha256: string;
}

export type CliCacheErrorCode = 'invalid-version' | 'platform' | 'registry' | 'integrity' | 'version' | 'io';

export class CliCacheError extends Error {
  constructor(
    readonly code: CliCacheErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CliCacheError';
  }
}

const PLATFORMS = new Set(['darwin', 'linux']);
const ARCHES = new Set(['arm64', 'x64']);

/** The SDK's platform package that carries the CLI binary for this machine. */
export function platformPackageName(platform: string, arch: string): string {
  if (!PLATFORMS.has(platform) || !ARCHES.has(arch)) {
    throw new CliCacheError(
      'platform',
      `no Claude Code CLI package for ${platform}-${arch} (macOS and Linux, arm64 and x64)`,
    );
  }
  return `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
}

export interface CliCacheOptions {
  readonly dir: string;
  readonly registry?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly fetch?: typeof fetch;
  readonly maxTarballBytes?: number;
}

export interface CachedCli {
  readonly sdkVersion: string;
  readonly cliVersion?: string;
}

export interface CliCache {
  /** The binary for `sdkVersion` that reports `cliVersion` — from the cache, or fetched and checked first. */
  resolve(sdkVersion: string, cliVersion: string): Promise<string>;
  /** What the cache holds. */
  cached(): CachedCli[];
}

function registryUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CliCacheError('registry', `registry ${JSON.stringify(text)} is not a URL`);
  }
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new CliCacheError('registry', 'the registry must be https:// (plain http only on this machine)');
  }
  return url;
}

/** Run `binary --version` and return the version it reports (its first word). */
function reportedVersion(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ['--version'],
      { timeout: VERSION_TIMEOUT_MS, env: { PATH: '/usr/bin:/bin', DISABLE_AUTOUPDATER: '1' }, maxBuffer: 1 << 16 },
      (error, stdout) => {
        if (error) reject(new CliCacheError('version', `the CLI did not answer --version: ${error.message}`));
        else resolve(String(stdout).trim().split(/\s+/)[0] ?? '');
      },
    );
  });
}

function run(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: 120_000, maxBuffer: 1 << 20 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${command} failed: ${String(stderr).trim() || error.message}`));
      else resolve();
    });
  });
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function readManifest(dir: string, sdkVersion: string): CliManifest | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, sdkVersion, MANIFEST), 'utf8')) as Partial<CliManifest>;
    if (
      value.version === 1 &&
      value.sdkVersion === sdkVersion &&
      typeof value.cliVersion === 'string' &&
      isCliVersion(value.cliVersion) &&
      typeof value.package === 'string' &&
      typeof value.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(value.sha256)
    ) {
      return value as CliManifest;
    }
  } catch {
    // Missing or unreadable: no manifest.
  }
  return undefined;
}

/** Throw unless the cache entry for `sdkVersion` is the agent's own (it carries the agent's manifest). */
function refuseForeign(dir: string, sdkVersion: string): void {
  if (readManifest(dir, sdkVersion)) return;
  throw new CliCacheError(
    'io',
    `${path.join(dir, sdkVersion)} is not the agent's (it has no manifest the agent wrote): it is left as it is — remove it to let the agent fetch the CLI`,
  );
}

/**
 * Put a staged `package/claude` into the cache: take its sha256, ask its version (it is not in the cache yet, and
 * comes from a checked tarball or a file the caller named), write the manifest beside it, rename it into place —
 * replacing whatever entry was there.
 */
async function placeStaged(
  dir: string,
  staged: { readonly folder: string; readonly sdkVersion: string; readonly cliVersion: string },
  origin: { readonly package: string; readonly integrity?: string },
): Promise<string> {
  const binary = path.join(staged.folder, 'claude');
  const sha256 = await sha256Of(binary);
  const reported = await reportedVersion(binary);
  if (reported !== staged.cliVersion) {
    throw new CliCacheError(
      'version',
      `${origin.package}@${staged.sdkVersion} reports Claude Code ${reported || '(nothing)'}, not ${staged.cliVersion} — refused and deleted`,
    );
  }
  const manifest: CliManifest = {
    version: 1,
    package: origin.package,
    sdkVersion: staged.sdkVersion,
    cliVersion: reported,
    ...(origin.integrity ? { integrity: origin.integrity } : {}),
    sha256,
  };
  fs.writeFileSync(path.join(staged.folder, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  const target = path.join(dir, staged.sdkVersion);
  if (fs.existsSync(target)) {
    refuseForeign(dir, staged.sdkVersion);
    const aside = `${target}.old-${randomBytes(6).toString('hex')}`;
    fs.renameSync(target, aside);
    fs.rmSync(aside, { recursive: true, force: true });
  }
  fs.renameSync(staged.folder, target);
  return path.join(target, 'claude');
}

/**
 * Adopt a Claude Code binary from disk into the cache under `sdkVersion` (an install bundle, a test): copied (a clone
 * where the file system can), digested, version-checked and written with a manifest like a download.
 */
export async function installLocalCli(options: {
  readonly dir: string;
  readonly sdkVersion: string;
  readonly cliVersion: string;
  readonly source: string;
}): Promise<string> {
  if (!isCliVersion(options.sdkVersion) || !isCliVersion(options.cliVersion)) {
    throw new CliCacheError('invalid-version', 'the SDK and CLI versions must be release versions');
  }
  fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(options.dir, `.staging-${options.sdkVersion}-`));
  try {
    const folder = path.join(staging, 'package');
    fs.mkdirSync(folder, { mode: 0o700 });
    fs.copyFileSync(options.source, path.join(folder, 'claude'), fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(path.join(folder, 'claude'), 0o755);
    return await placeStaged(
      options.dir,
      { folder, sdkVersion: options.sdkVersion, cliVersion: options.cliVersion },
      { package: 'local' },
    );
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function createCliCache(options: CliCacheOptions): CliCache {
  const registry = registryUrl(options.registry ?? DEFAULT_REGISTRY);
  const doFetch = options.fetch ?? fetch;
  const maxBytes = options.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  /** The last ask per SDK version: asks for one version run one after the other (one download serves them all). */
  const queue = new Map<string, Promise<unknown>>();
  /** Digests this process already took: binary path → its file identity and change time, and the digest. */
  const digests = new Map<string, { identity: string; sha256: string }>();

  const binaryPath = (sdkVersion: string) => path.join(options.dir, sdkVersion, 'claude');

  /** The cached entry, when its binary is exactly the one its manifest names — checked before anything runs it. */
  const verified = async (sdkVersion: string): Promise<CliManifest | undefined> => {
    const manifest = readManifest(options.dir, sdkVersion);
    if (!manifest) return undefined;
    const binary = binaryPath(sdkVersion);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(binary);
    } catch {
      return undefined;
    }
    if (!stat.isFile()) return undefined;
    // Any write to the file changes its change time, which no process can set back.
    const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    let known = digests.get(binary);
    if (known?.identity !== identity) {
      known = { identity, sha256: await sha256Of(binary) };
      digests.set(binary, known);
    }
    return known.sha256 === manifest.sha256 ? manifest : undefined;
  };

  /** Delete an entry the agent made (never one without its manifest). */
  const drop = (sdkVersion: string) => {
    digests.delete(binaryPath(sdkVersion));
    if (!fs.existsSync(path.join(options.dir, sdkVersion))) return;
    refuseForeign(options.dir, sdkVersion);
    fs.rmSync(path.join(options.dir, sdkVersion), { recursive: true, force: true });
  };

  const download = async (sdkVersion: string, cliVersion: string): Promise<string> => {
    const pkg = platformPackageName(platform, arch);
    const docUrl = new URL(
      `${registry.pathname.replace(/\/$/, '')}/${pkg.replace('/', '%2f')}/${sdkVersion}`,
      registry,
    );
    let doc: { name?: unknown; version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } };
    try {
      const response = await doFetch(docUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      doc = (await response.json()) as typeof doc;
    } catch (error) {
      throw new CliCacheError(
        'registry',
        `cannot read ${pkg}@${sdkVersion} from ${registry.origin}: ${(error as Error).message}`,
      );
    }
    if (doc?.name !== pkg || doc.version !== sdkVersion || typeof doc.dist?.tarball !== 'string') {
      throw new CliCacheError('registry', `${registry.origin} answered for another package than ${pkg}@${sdkVersion}`);
    }
    const tarballUrl = new URL(doc.dist.tarball);
    if (tarballUrl.origin !== registry.origin) {
      throw new CliCacheError('registry', `${pkg}@${sdkVersion}: the tarball is not on ${registry.origin}`);
    }
    const expected = String(doc.dist.integrity ?? '')
      .split(/\s+/)
      .filter((entry) => entry.startsWith('sha512-'))
      .map((entry) => entry.slice('sha512-'.length).split('?')[0]);
    if (expected.length === 0) {
      throw new CliCacheError('integrity', `${pkg}@${sdkVersion} has no sha512 integrity in the registry`);
    }

    fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    const staging = path.join(options.dir, `.staging-${sdkVersion}-${randomBytes(6).toString('hex')}`);
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      // 2. Stream to disk, hashing as it goes.
      const tgz = path.join(staging, 'package.tgz');
      let response: Response;
      try {
        response = await doFetch(tarballUrl, { signal: AbortSignal.timeout(10 * 60_000) });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      } catch (error) {
        throw new CliCacheError('registry', `cannot download ${pkg}@${sdkVersion}: ${(error as Error).message}`);
      }
      const hash = createHash('sha512');
      const out = fs.openSync(tgz, 'wx', 0o600);
      let size = 0;
      try {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new CliCacheError('registry', `${pkg}@${sdkVersion} is larger than ${maxBytes} bytes`);
          }
          hash.update(value);
          fs.writeSync(out, value);
        }
      } finally {
        fs.closeSync(out);
      }
      const digest = hash.digest('base64');
      if (!expected.includes(digest)) {
        throw new CliCacheError(
          'integrity',
          `${pkg}@${sdkVersion}: the tarball's sha512 is not the registry's integrity — refused and deleted`,
        );
      }

      // 3. Unpack the binary alone, and ask it its version.
      const unpacked = path.join(staging, 'out');
      fs.mkdirSync(unpacked, { mode: 0o700 });
      try {
        await run('tar', ['-xzf', tgz, '-C', unpacked, 'package/claude']);
      } catch (error) {
        throw new CliCacheError('io', `${pkg}@${sdkVersion}: cannot unpack the CLI: ${(error as Error).message}`);
      }
      const staged = path.join(unpacked, 'package', 'claude');
      const stat = fs.lstatSync(staged, { throwIfNoEntry: false });
      if (!stat?.isFile()) throw new CliCacheError('io', `${pkg}@${sdkVersion} holds no CLI binary`);
      fs.chmodSync(staged, 0o755);
      fs.rmSync(path.join(unpacked, 'package', 'package.json'), { force: true });

      // 4. Digest, version, manifest — then into place in one rename.
      digests.delete(binaryPath(sdkVersion));
      await placeStaged(
        options.dir,
        { folder: path.join(unpacked, 'package'), sdkVersion, cliVersion },
        { package: pkg, integrity: String(doc.dist.integrity) },
      );
      return binaryPath(sdkVersion);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  };

  const resolveOnce = async (sdkVersion: string, cliVersion: string): Promise<string> => {
    const manifest = await verified(sdkVersion);
    if (manifest?.cliVersion === cliVersion) return binaryPath(sdkVersion);
    // Not the binary it verified, or another CLI version than asked: fetch it again — over an entry the agent made only.
    drop(sdkVersion);
    await download(sdkVersion, cliVersion);
    const fresh = await verified(sdkVersion);
    if (fresh?.cliVersion !== cliVersion) {
      throw new CliCacheError('io', `the CLI for SDK ${sdkVersion} did not stay as it was placed`);
    }
    return binaryPath(sdkVersion);
  };

  return {
    resolve(sdkVersion, cliVersion) {
      if (!isCliVersion(sdkVersion) || !isCliVersion(cliVersion)) {
        return Promise.reject(
          new CliCacheError('invalid-version', 'the SDK and CLI versions must be release versions'),
        );
      }
      const before = queue.get(sdkVersion) ?? Promise.resolve();
      const job = before.catch(() => undefined).then(() => resolveOnce(sdkVersion, cliVersion));
      queue.set(sdkVersion, job);
      void job
        .catch(() => undefined)
        .then(() => {
          if (queue.get(sdkVersion) === job) queue.delete(sdkVersion);
        });
      return job;
    },
    cached() {
      if (!fs.existsSync(options.dir)) return [];
      return fs
        .readdirSync(options.dir)
        .filter((entry) => isCliVersion(entry) && fs.existsSync(binaryPath(entry)))
        .sort()
        .flatMap((sdkVersion) => {
          const manifest = readManifest(options.dir, sdkVersion);
          return manifest ? [{ sdkVersion, cliVersion: manifest.cliVersion }] : [];
        });
    },
  };
}
