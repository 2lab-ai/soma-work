/**
 * The node agent the main host hands out (#1529): `packages/soma-agent` as one esbuild file
 * (`scripts/build/agent-bundle.cjs`), at `dist/agent/soma-agent.mjs` under the runtime root — the path
 * `src/cli/production-seams.ts` names (`PACKAGED_AGENT_BUNDLE`, the runtime bundle contract; a test keeps the two
 * equal). `GET /agent/install.sh` bakes in its sha256 and `GET /agent/bundle/<sha256>.mjs` serves it under that hash
 * only, so an installer always fetches the exact bytes it checks.
 *
 * The file is read again when its size or mtime changes (a deploy replaces it while the daemon runs).
 *
 * RN-10a (#1675) — its version is the one its banner names (`// soma-agent-version: <version>` near the top, written by
 * the build from packages/soma-agent/package.json): read from the bytes served, never from this process's own code, so
 * what a node is offered is what it gets. No banner — no version, and no node is offered it.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCliVersion } from '@soma/remote-node/control-frames';

export const AGENT_BUNDLE_RELATIVE_PATH = 'dist/agent/soma-agent.mjs';

export interface AgentBundle {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
  /** RN-10a — the agent version its banner names, or undefined (no banner, or not a version). */
  readonly version?: string;
}

/** Where the banner is looked for: the head of the file (after the hashbang), never deep in the code. */
const BANNER_SPAN = 1024;
const BANNER = /^\/\/ soma-agent-version: (\S+)$/m;

/** The version the bundle's banner names, or undefined. */
function bannerVersion(bytes: Buffer): string | undefined {
  const match = BANNER.exec(bytes.subarray(0, BANNER_SPAN).toString('utf8'));
  return match && isCliVersion(match[1]) ? match[1] : undefined;
}

/** The runtime root: two levels above this module (`src/remote-node` under tsx, `dist/remote-node` when built). */
export function defaultAgentBundlePath(): string {
  return path.join(path.resolve(__dirname, '..', '..'), AGENT_BUNDLE_RELATIVE_PATH);
}

const cache = new Map<string, { size: number; mtimeMs: number; bundle: AgentBundle }>();

/** The bundle at `file` and its sha256, or undefined when there is none (a tree that did not build it). */
export function readAgentBundle(file: string = defaultAgentBundlePath()): AgentBundle | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    cache.delete(file);
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  const hit = cache.get(file);
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.bundle;
  const bytes = fs.readFileSync(file);
  const version = bannerVersion(bytes);
  const bundle: AgentBundle = {
    path: file,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    ...(version ? { version } : {}),
  };
  cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, bundle });
  return bundle;
}
