/**
 * The node registry (#1529, .prd/42 §1 · §6): the machines registered as remote execution nodes, in
 * `DATA_DIR/remote-nodes.json`, written atomically with a `.bak` (rules/config.md). One row per node:
 *
 *   id · owner (the Slack user whose token registered it) · name · kind ('personal') · os · arch · cores · memBytes ·
 *   workRoot · publicKey (base64 DER SPKI, Ed25519) · createdAt · lastSeen · revokedAt? · sandboxOff? (#1533 — the
 *   owner turned the node's sandbox off: absent = on, D3; only the owner changes it, `setSandbox`) · allowedRoots?
 *   (RN-9 #1540, D6 — the folders of the node under which its owner allows a card to work in an existing checkout:
 *   canonical absolute node paths, each the real path the node answered when it was added; only the owner changes them,
 *   `addAllowedRoot` · `removeAllowedRoot`; absent = none — the work root is not one by itself)
 *
 * Deleting a node (`revoke`) drops its key and stamps `revokedAt`; the row stays, so who had which node is still
 * known, and a login with the old key is answered `revoked`. Only the key the node made is here — never anything
 * the node keeps secret. A file that cannot be read (and no usable `.bak`) throws: never "no nodes".
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { isCanonicalNodePath, isNodeCheckout } from '@soma/remote-node/frames';
import { Logger } from '../logger';

export const REMOTE_NODES_FILE = 'remote-nodes.json';

const logger = new Logger('RemoteNodeRegistry');
const warn = (message: string, detail?: unknown) => logger.warn(message, detail);

export interface RemoteNodeRecord {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly kind: 'personal';
  readonly os: string;
  readonly arch: string;
  readonly cores: number;
  readonly memBytes: number;
  readonly workRoot: string;
  /** Empty once the node is deleted. */
  readonly publicKey: string;
  readonly createdAt: string;
  readonly lastSeen: string | null;
  readonly revokedAt?: string;
  /**
   * #1533 (D3) — the owner turned this node's SDK sandbox off. Absent: on. Applies to the owner's own turns only; any
   * other speaker's turn on the node (an admin's instruction, D4) runs with the default profile (R16).
   */
  readonly sandboxOff?: true;
  /**
   * RN-7 (review R2 of #1611, G4) — the agent version the node's last `hello` said: whether it answers reads is judged by
   * it while the node is offline too (no read is sent to judge it). Absent: no hello since it was kept.
   */
  readonly agentVersion?: string;
  /**
   * RN-9 (#1540, D6-a) — where on the node its owner allows a card's existing checkout: canonical absolute node paths
   * (each the real path the node answered when it was allowed), at most {@link MAX_ALLOWED_ROOTS}. Absent: none — the
   * node's work root is not one by itself. Only the owner changes them (an admin neither, R16).
   */
  readonly allowedRoots?: readonly string[];
}

/** RN-9 (#1540) — the most allowed roots one node keeps. */
export const MAX_ALLOWED_ROOTS = 16;

/** RN-9 — an allowed root a node row may hold: a canonical absolute node path, not `/`. */
function isAllowedRoot(value: unknown): value is string {
  return typeof value === 'string' && value !== '/' && isCanonicalNodePath(value);
}

/**
 * RN-9 — the allowed root of `row` a card's checkout lies in now: the one it was chosen under while that is still
 * allowed, else (review fable 7 — that root taken back) the deepest allowed root that still holds it; undefined when none
 * does. The node turns (each spawn) and the node reads (each card read) both ask it.
 */
export function allowedRootOf(
  row: { readonly allowedRoots?: readonly string[] },
  checkout: { readonly root: string; readonly path: string },
): string | undefined {
  const roots = row.allowedRoots ?? [];
  if (roots.includes(checkout.root)) return checkout.root;
  return [...roots]
    .filter((root) => isNodeCheckout({ root, path: checkout.path }))
    .sort((a, b) => b.length - a.length)[0];
}

/** RN-9 — an allowed root was not changed: not the node's owner, no such (live) node, a bad path, or past the cap. */
export class NodeAllowedRootRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeAllowedRootRefusedError';
  }
}

/** #1533 — the sandbox switch of a node was not changed: not its owner, or no such (live) node. */
export class NodeSandboxSwitchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeSandboxSwitchRefusedError';
  }
}

export interface NewRemoteNode {
  readonly owner: string;
  readonly name: string;
  readonly os: string;
  readonly arch: string;
  readonly cores: number;
  readonly memBytes: number;
  readonly workRoot: string;
  readonly publicKey: string;
}

/** What a node's `hello` says about the machine (and its agent) — kept when it differs from the row. */
export interface MachineFacts {
  readonly os: string;
  readonly arch: string;
  readonly cores: number;
  readonly memBytes: number;
  readonly workRoot: string;
  readonly agentVersion?: string;
}

interface RegistryFile {
  version: 1;
  nodes: RemoteNodeRecord[];
}

function parseRecord(raw: unknown): RemoteNodeRecord {
  const r = raw as Record<string, unknown>;
  const str = (key: string) => {
    if (typeof r?.[key] !== 'string') throw new Error(`a node row has no ${key}`);
    return r[key] as string;
  };
  const num = (key: string) => {
    if (typeof r?.[key] !== 'number' || !Number.isSafeInteger(r[key])) throw new Error(`a node row has no ${key}`);
    return r[key] as number;
  };
  if (r.kind !== 'personal') throw new Error('a node row has an unknown kind');
  if (r.lastSeen !== null && typeof r.lastSeen !== 'string') throw new Error('a node row has a bad lastSeen');
  if (r.revokedAt !== undefined && typeof r.revokedAt !== 'string') throw new Error('a node row has a bad revokedAt');
  // Never read as off by accident: only `true` means off, and anything else but absence is a damaged row.
  if (r.sandboxOff !== undefined && r.sandboxOff !== true) throw new Error('a node row has a bad sandboxOff');
  // RN-9 — never read as "no roots" by accident: anything but a short list of distinct canonical roots is damage.
  const roots = r.allowedRoots;
  if (
    roots !== undefined &&
    (!Array.isArray(roots) ||
      roots.length === 0 ||
      roots.length > MAX_ALLOWED_ROOTS ||
      !roots.every(isAllowedRoot) ||
      new Set(roots).size !== roots.length)
  ) {
    throw new Error('a node row has bad allowedRoots');
  }
  if (r.agentVersion !== undefined && typeof r.agentVersion !== 'string')
    throw new Error('a node row has a bad agentVersion');
  return {
    id: str('id'),
    owner: str('owner'),
    name: str('name'),
    kind: 'personal',
    os: str('os'),
    arch: str('arch'),
    cores: num('cores'),
    memBytes: num('memBytes'),
    workRoot: str('workRoot'),
    publicKey: str('publicKey'),
    createdAt: str('createdAt'),
    lastSeen: r.lastSeen as string | null,
    ...(r.revokedAt !== undefined ? { revokedAt: r.revokedAt as string } : {}),
    ...(r.sandboxOff === true ? { sandboxOff: true as const } : {}),
    ...(roots !== undefined ? { allowedRoots: [...(roots as string[])] } : {}),
    ...(r.agentVersion !== undefined ? { agentVersion: r.agentVersion as string } : {}),
  };
}

function parseFile(raw: unknown): RegistryFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const { version, nodes } = raw as { version?: unknown; nodes?: unknown };
  if (version !== 1) throw new Error(`unknown version ${String(version)}`);
  if (!Array.isArray(nodes)) throw new Error('nodes is not a list');
  return { version: 1, nodes: nodes.map(parseRecord) };
}

export class RemoteNodeRegistry {
  private readonly file: string;
  private readonly now: () => number;

  constructor(options: { readonly dataDir: string; readonly now?: () => number }) {
    this.file = path.join(options.dataDir, REMOTE_NODES_FILE);
    this.now = options.now ?? Date.now;
  }

  /** Every row, deleted ones too. Throws when the registry cannot be read. */
  list(): RemoteNodeRecord[] {
    return this.load().nodes;
  }

  /** The nodes that are not deleted. */
  active(): RemoteNodeRecord[] {
    return this.list().filter((n) => n.revokedAt === undefined);
  }

  get(id: string): RemoteNodeRecord | undefined {
    return this.list().find((n) => n.id === id);
  }

  add(input: NewRemoteNode): RemoteNodeRecord {
    const state = this.load();
    let id: string;
    do id = `node_${randomBytes(8).toString('hex')}`;
    while (state.nodes.some((n) => n.id === id));
    const node: RemoteNodeRecord = {
      id,
      owner: input.owner,
      name: input.name,
      kind: 'personal',
      os: input.os,
      arch: input.arch,
      cores: input.cores,
      memBytes: input.memBytes,
      workRoot: input.workRoot,
      publicKey: input.publicKey,
      createdAt: new Date(this.now()).toISOString(),
      lastSeen: null,
    };
    state.nodes.push(node);
    this.save(state);
    return node;
  }

  /**
   * Delete: drop the key, stamp the time. The row as it is now, or undefined when there is no node `id`. One write
   * decides it (throws when that fails: nothing changed). Then no `.bak` older than the delete may stay — a damaged
   * live file would bring the key back from it: the `.bak` is refreshed, or removed when that fails; when it can be
   * neither, this throws (the delete itself stands in the live file). A node already deleted gets that last step again
   * (a retried delete) and its row back unchanged.
   */
  revoke(id: string): RemoteNodeRecord | undefined {
    const state = this.load();
    const index = state.nodes.findIndex((n) => n.id === id);
    if (index < 0) return undefined;
    const node = state.nodes[index];
    if (node.revokedAt === undefined) {
      state.nodes[index] = { ...node, publicKey: '', revokedAt: this.isoNow() };
      this.save(state);
    }
    this.refreshBackup(state);
    return state.nodes[index];
  }

  /**
   * #1533 (D3) — the owner turns the node's sandbox off (`{off: true}`) or back on. Nobody else may — an admin neither,
   * admin mode or not; a deleted or unknown node neither ({@link NodeSandboxSwitchRefusedError}). The row as it is now.
   */
  setSandbox(id: string, userId: string, change: { readonly off: boolean }): RemoteNodeRecord {
    const node = this.get(id);
    if (!node || node.revokedAt !== undefined) throw new NodeSandboxSwitchRefusedError('no such node');
    if (node.owner !== userId) throw new NodeSandboxSwitchRefusedError("only the node's owner changes its sandbox");
    const next = this.update(id, (row) => {
      const { sandboxOff: _was, ...rest } = row;
      return change.off ? { ...rest, sandboxOff: true } : rest;
    });
    if (!next) throw new NodeSandboxSwitchRefusedError('no such node');
    return next;
  }

  /**
   * RN-9 (#1540, D6-a) — the owner allows `root` on the node (the real path the node answered — the caller asked it).
   * Nobody else may — an admin neither; a deleted or unknown node neither; a root that is not a canonical absolute path,
   * or one past {@link MAX_ALLOWED_ROOTS}, neither ({@link NodeAllowedRootRefusedError}). A root it has already: the row
   * as it is. The row as it is now.
   */
  addAllowedRoot(id: string, userId: string, root: string): RemoteNodeRecord {
    const node = this.ownersLiveNode(id, userId);
    if (!isAllowedRoot(root)) throw new NodeAllowedRootRefusedError('an allowed root is a canonical absolute path');
    const roots = node.allowedRoots ?? [];
    if (roots.includes(root)) return node;
    if (roots.length >= MAX_ALLOWED_ROOTS) {
      throw new NodeAllowedRootRefusedError(`a node keeps at most ${MAX_ALLOWED_ROOTS} allowed roots`);
    }
    const next = this.update(id, (row) => ({ ...row, allowedRoots: [...(row.allowedRoots ?? []), root] }));
    if (!next) throw new NodeAllowedRootRefusedError('no such node');
    return next;
  }

  /** RN-9 — the owner takes `root` back (only the owner; a root the node does not have is refused). The row now. */
  removeAllowedRoot(id: string, userId: string, root: string): RemoteNodeRecord {
    const node = this.ownersLiveNode(id, userId);
    if (!(node.allowedRoots ?? []).includes(root))
      throw new NodeAllowedRootRefusedError('not an allowed root of the node');
    const next = this.update(id, (row) => {
      const { allowedRoots: was, ...rest } = row;
      const kept = (was ?? []).filter((r) => r !== root);
      return kept.length > 0 ? { ...rest, allowedRoots: kept } : rest;
    });
    if (!next) throw new NodeAllowedRootRefusedError('no such node');
    return next;
  }

  /** RN-9 — the live node `id` of `userId`, or {@link NodeAllowedRootRefusedError}. */
  private ownersLiveNode(id: string, userId: string): RemoteNodeRecord {
    const node = this.get(id);
    if (!node || node.revokedAt !== undefined) throw new NodeAllowedRootRefusedError('no such node');
    if (node.owner !== userId) throw new NodeAllowedRootRefusedError("only the node's owner changes its allowed roots");
    return node;
  }

  /** The node was heard from now. */
  touch(id: string, at: number = this.now()): void {
    this.update(id, (node) => ({ ...node, lastSeen: new Date(at).toISOString() }));
  }

  /** Keep what the node's `hello` says about its machine, when it changed. */
  recordHello(id: string, facts: MachineFacts): void {
    this.update(id, (node) =>
      node.os === facts.os &&
      node.arch === facts.arch &&
      node.cores === facts.cores &&
      node.memBytes === facts.memBytes &&
      node.workRoot === facts.workRoot &&
      (facts.agentVersion === undefined || node.agentVersion === facts.agentVersion)
        ? undefined
        : { ...node, ...facts },
    );
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  /** Replace row `id` with what `change` returns; undefined from it (or no such row) changes nothing. */
  private update(
    id: string,
    change: (node: RemoteNodeRecord) => RemoteNodeRecord | undefined,
  ): RemoteNodeRecord | undefined {
    const state = this.load();
    const index = state.nodes.findIndex((n) => n.id === id);
    if (index < 0) return undefined;
    const next = change(state.nodes[index]);
    if (!next) return undefined;
    state.nodes[index] = next;
    this.save(state);
    return next;
  }

  /**
   * After a write that a `.bak` fallback must not undo: write again, which promotes the new live file to `.bak` (both
   * copies hold the change). When that fails, the `.bak` from before the change is removed instead — no `.bak` beats a
   * stale one. When that fails too, throw: the change is in the live file, but it is not safe.
   */
  private refreshBackup(state: RegistryFile): void {
    try {
      this.save(state);
      return;
    } catch (error) {
      logger.warn('The registry change is saved, but its .bak could not be refreshed; removing the old .bak', {
        error: (error as Error)?.message,
      });
    }
    fs.rmSync(`${this.file}.bak`, { force: true });
  }

  private load(): RegistryFile {
    return readJsonWithBackup(this.file, parseFile, { warn }) ?? { version: 1, nodes: [] };
  }

  private save(state: RegistryFile): void {
    atomicWriteJson(this.file, state, {
      warn,
      validatePrevious: (raw) => {
        parseFile(raw);
        return true;
      },
    });
  }
}
