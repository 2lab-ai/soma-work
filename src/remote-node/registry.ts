/**
 * The node registry (#1529, .prd/42 §1 · §6): the machines registered as remote execution nodes, in
 * `DATA_DIR/remote-nodes.json`, written atomically with a `.bak` (rules/config.md). One row per node:
 *
 *   id · owner (the Slack user whose token registered it) · name · kind ('personal') · os · arch · cores · memBytes ·
 *   workRoot · publicKey (base64 DER SPKI, Ed25519) · createdAt · lastSeen · revokedAt?
 *
 * Deleting a node (`revoke`) drops its key and stamps `revokedAt`; the row stays, so who had which node is still
 * known, and a login with the old key is answered `revoked`. Only the key the node made is here — never anything
 * the node keeps secret. A file that cannot be read (and no usable `.bak`) throws: never "no nodes".
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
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

/** What a node's `hello` says about the machine — kept when it differs from the row. */
export interface MachineFacts {
  readonly os: string;
  readonly arch: string;
  readonly cores: number;
  readonly memBytes: number;
  readonly workRoot: string;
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
      node.workRoot === facts.workRoot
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
