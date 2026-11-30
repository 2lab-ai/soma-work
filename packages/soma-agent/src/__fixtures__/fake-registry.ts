/**
 * A local npm registry stand-in for the CLI cache tests (#1528). It serves a version document
 * (`GET /<scope>%2f<name>/<version>` → `{name, version, dist: {tarball, integrity}}`) and the tarball it names, and
 * counts the requests — so a test can see one download for many concurrent asks, and a document whose `integrity`
 * does not match the bytes it serves.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';

export interface PackedCli {
  readonly tgz: Buffer;
  /** `sha512-<base64>` of the tarball, as npm writes it in `dist.integrity`. */
  readonly integrity: string;
}

/** Pack `claudePath` as npm would publish the platform package: `package/claude` + `package/package.json`. */
export function packCli(workDir: string, claudePath: string, name: string, version: string): PackedCli {
  const staging = fs.mkdtempSync(path.join(workDir, 'pack-'));
  fs.mkdirSync(path.join(staging, 'package'));
  fs.copyFileSync(claudePath, path.join(staging, 'package', 'claude'));
  fs.chmodSync(path.join(staging, 'package', 'claude'), 0o755);
  fs.writeFileSync(path.join(staging, 'package', 'package.json'), JSON.stringify({ name, version }));
  const out = path.join(staging, 'package.tgz');
  // COPYFILE_DISABLE: macOS tar would otherwise add AppleDouble `._` entries for extended attributes.
  execFileSync('tar', ['-czf', out, '-C', staging, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const tgz = fs.readFileSync(out);
  fs.rmSync(staging, { recursive: true, force: true });
  return { tgz, integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}` };
}

interface Published {
  readonly packed: PackedCli;
  readonly integrity: string;
  readonly tarballOrigin?: string;
}

export interface FakeRegistry {
  readonly url: string;
  /** Every request path, in order. */
  readonly requests: string[];
  /**
   * Serve `packed` as `name@version`. `integrity` overrides what the version document claims; `tarballOrigin` makes
   * the document point at another host for the tarball.
   */
  publish(
    name: string,
    version: string,
    packed: PackedCli,
    options?: { integrity?: string; tarballOrigin?: string },
  ): void;
  tarballRequests(): number;
  metadataRequests(): number;
  close(): Promise<void>;
}

export async function startFakeRegistry(options: { tarballDelayMs?: number } = {}): Promise<FakeRegistry> {
  const published = new Map<string, Published>();
  const tarballs = new Map<string, Buffer>();
  const requests: string[] = [];
  let url = '';
  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? '/';
    requests.push(reqPath);
    const tarball = reqPath.match(/^\/tarballs\/([A-Za-z0-9._-]+)\.tgz$/);
    if (req.method === 'GET' && tarball) {
      const bytes = tarballs.get(tarball[1]);
      if (!bytes) {
        res.writeHead(404).end();
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
        res.end(bytes);
      }, options.tarballDelayMs ?? 0);
      return;
    }
    const doc = reqPath.match(/^\/(@[^/]+)%2[fF]([^/]+)\/([^/]+)$/);
    const key = doc ? `${doc[1]}/${doc[2]}@${doc[3]}` : '';
    const entry = published.get(key);
    if (req.method !== 'GET' || !doc || !entry) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
      return;
    }
    const id = `${doc[2]}-${doc[3]}`;
    tarballs.set(id, entry.packed.tgz);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        name: `${doc[1]}/${doc[2]}`,
        version: doc[3],
        dist: { tarball: `${entry.tarballOrigin ?? url}/tarballs/${id}.tgz`, integrity: entry.integrity },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    requests,
    publish(name, version, packed, publishOptions = {}) {
      published.set(`${name}@${version}`, {
        packed,
        integrity: publishOptions.integrity ?? packed.integrity,
        tarballOrigin: publishOptions.tarballOrigin,
      });
    },
    tarballRequests: () => requests.filter((r) => r.startsWith('/tarballs/')).length,
    metadataRequests: () => requests.filter((r) => !r.startsWith('/tarballs/')).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
