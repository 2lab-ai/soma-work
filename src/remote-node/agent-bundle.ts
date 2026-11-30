/**
 * The node agent the main host hands out (#1529): `packages/soma-agent` as one esbuild file
 * (`scripts/build/agent-bundle.cjs`), at `dist/agent/soma-agent.mjs` under the runtime root — the path
 * `src/cli/production-seams.ts` names (`PACKAGED_AGENT_BUNDLE`, the runtime bundle contract; a test keeps the two
 * equal). `GET /agent/install.sh` bakes in its sha256 and `GET /agent/bundle/<sha256>.mjs` serves it under that hash
 * only, so an installer always fetches the exact bytes it checks.
 *
 * The file is read again when its size or mtime changes (a deploy replaces it while the daemon runs).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const AGENT_BUNDLE_RELATIVE_PATH = 'dist/agent/soma-agent.mjs';

export interface AgentBundle {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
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
  const bundle: AgentBundle = {
    path: file,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  };
  cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, bundle });
  return bundle;
}
