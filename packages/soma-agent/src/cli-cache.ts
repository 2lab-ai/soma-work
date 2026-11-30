/**
 * The node's Claude Code CLI cache (#1528, .prd/42 §1 · §8). The main side names the Agent SDK version it runs and the
 * CLI version that SDK pins; the node runs exactly that CLI, its own copy:
 *
 *   `<cache>/<sdkVersion>/claude`
 *
 * Missing → fetched from the npm registry as the SDK's own platform package
 * (`@anthropic-ai/claude-agent-sdk-<darwin|linux>-<arm64|x64>@<sdkVersion>`, the package the SDK itself installs):
 *
 *   1. the version document (`GET <registry>/<package>/<sdkVersion>`) names the tarball and its `dist.integrity`;
 *      the tarball must come from the same registry;
 *   2. the tarball is streamed to a staging folder while its sha512 is computed — a digest other than the document's
 *      is refused and everything staged is deleted;
 *   3. only `package/claude` is unpacked; the binary's `--version` must be the asked CLI version, or it is refused
 *      and deleted;
 *   4. the staging folder is renamed into place (atomic), so the cache never holds a half-written binary.
 *
 * A cached binary is checked with `--version` once per process too. Concurrent asks for the same version share one
 * download. Versions are checked to a release format before anything else: they become a URL and a folder name.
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
/** The file next to a cached binary that records the CLI version it reported (for `hello` and `status`). */
const VERSION_FILE = 'cli-version';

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

export function createCliCache(options: CliCacheOptions): CliCache {
  const registry = registryUrl(options.registry ?? DEFAULT_REGISTRY);
  const doFetch = options.fetch ?? fetch;
  const maxBytes = options.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const inflight = new Map<string, Promise<string>>();
  /** Binaries already checked by this process: path → the version they reported. */
  const checked = new Map<string, string>();

  const binaryPath = (sdkVersion: string) => path.join(options.dir, sdkVersion, 'claude');

  const adopt = async (binary: string, cliVersion: string): Promise<boolean> => {
    const known = checked.get(binary);
    const reported = known ?? (await reportedVersion(binary));
    if (!known) checked.set(binary, reported);
    return reported === cliVersion;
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
      const reported = await reportedVersion(staged);
      if (reported !== cliVersion) {
        throw new CliCacheError(
          'version',
          `${pkg}@${sdkVersion} reports Claude Code ${reported || '(nothing)'}, not ${cliVersion} — refused and deleted`,
        );
      }
      fs.writeFileSync(path.join(unpacked, 'package', VERSION_FILE), `${reported}\n`, { mode: 0o600 });
      fs.rmSync(path.join(unpacked, 'package', 'package.json'), { force: true });

      // 4. Into place in one rename.
      const target = path.join(options.dir, sdkVersion);
      try {
        fs.renameSync(path.join(unpacked, 'package'), target);
      } catch (error) {
        // Another agent process put the same version there first: use that one (checked below like any hit).
        if (!fs.existsSync(binaryPath(sdkVersion))) throw error;
      }
      return binaryPath(sdkVersion);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  };

  const resolveOnce = async (sdkVersion: string, cliVersion: string): Promise<string> => {
    const binary = binaryPath(sdkVersion);
    if (!fs.existsSync(binary)) await download(sdkVersion, cliVersion);
    if (!(await adopt(binary, cliVersion))) {
      throw new CliCacheError(
        'version',
        `the cached CLI for SDK ${sdkVersion} reports Claude Code ${checked.get(binary)}, not ${cliVersion}`,
      );
    }
    const versionFile = path.join(options.dir, sdkVersion, VERSION_FILE);
    if (!fs.existsSync(versionFile)) fs.writeFileSync(versionFile, `${cliVersion}\n`, { mode: 0o600 });
    return binary;
  };

  return {
    resolve(sdkVersion, cliVersion) {
      if (!isCliVersion(sdkVersion) || !isCliVersion(cliVersion)) {
        return Promise.reject(
          new CliCacheError('invalid-version', 'the SDK and CLI versions must be release versions'),
        );
      }
      const key = `${sdkVersion} ${cliVersion}`;
      const running = inflight.get(key);
      if (running) return running;
      const job = resolveOnce(sdkVersion, cliVersion).finally(() => inflight.delete(key));
      inflight.set(key, job);
      return job;
    },
    cached() {
      if (!fs.existsSync(options.dir)) return [];
      return fs
        .readdirSync(options.dir)
        .filter((entry) => isCliVersion(entry) && fs.existsSync(binaryPath(entry)))
        .sort()
        .map((sdkVersion) => {
          const recorded = (() => {
            try {
              return fs.readFileSync(path.join(options.dir, sdkVersion, VERSION_FILE), 'utf8').trim();
            } catch {
              return undefined;
            }
          })();
          return recorded && isCliVersion(recorded) ? { sdkVersion, cliVersion: recorded } : { sdkVersion };
        });
    },
  };
}
