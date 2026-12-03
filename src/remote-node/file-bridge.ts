/**
 * The file bridge of a node turn (#1532, .prd/42 §3 `rpc` · §4, R9): a relayed tool that sends a file to Slack
 * (slack-mcp `send_file` · `send_media`) names a path on the node — the session's folder there — while the server runs
 * on the main side. Before the call runs, the bridge brings that file over the turn's data connection (`rpc`
 * `file-read`, one piece at a time) into the turn's staging folder here, and the call gets that copy's path instead.
 *
 * Refused, and nothing read: a path outside the session's folder on the node, a turn that has ended (checked before
 * every piece), a file larger than the cap (the size the node reports, and the bytes that actually come). The node checks
 * the folder too, on its own disk (`packages/soma-agent/src/turn-files.ts`). A refusal fails the call, never the turn.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fromWireData, MAX_FRAME_DATA_BYTES } from '@soma/remote-node/frames';
import type { RelayCallPreparer } from './mcp-relay';

/** The largest file the bridge brings over: slack-mcp's own upload cap (1 GiB, R9). */
export const MAX_BRIDGED_FILE_BYTES = 1_073_741_824;

/** The relayed tools that take a file from the node, and the argument that names it. */
export const BRIDGED_FILE_TOOLS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'slack-mcp': { send_file: 'file_path', send_media: 'file_path' },
};

export class FileBridgeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileBridgeRefusedError';
  }
}

export interface FileBridgeOptions {
  /** The session's folder on the node (the placement's `workDir`). */
  readonly workDir: string;
  /** The turn is still alive. */
  readonly alive: () => boolean;
  /** One `rpc` `file-read` call to the node: its answer, or a rejection (a `fail`, the turn's end, a timeout). */
  readonly read: (params: {
    path: string;
    offset: number;
    length: number;
  }) => Promise<Readonly<Record<string, string>>>;
  /** Where the copies go (default: a new folder in the OS temp dir, made on first use). */
  readonly stagingRoot?: string;
  readonly maxBytes?: number;
}

/** `candidate` as a path inside `root` (both POSIX, absolute), normalised — or undefined when it is not inside. */
export function insideFolder(root: string, candidate: string): string | undefined {
  if (!path.posix.isAbsolute(candidate) || /[\0\r\n]/.test(candidate)) return undefined;
  const normal = path.posix.normalize(candidate);
  const relative = path.posix.relative(path.posix.normalize(root), normal);
  if (relative === '' || relative.startsWith('..') || path.posix.isAbsolute(relative)) return undefined;
  return normal;
}

export class FileBridge implements RelayCallPreparer {
  private staging: string | undefined;
  private readonly maxBytes: number;

  constructor(private readonly options: FileBridgeOptions) {
    this.maxBytes = options.maxBytes ?? MAX_BRIDGED_FILE_BYTES;
  }

  /** The folder the copies go to (made on first use) — a relayed server's upload root. */
  stagingDir(): string {
    if (!this.staging) {
      const root = this.options.stagingRoot ?? os.tmpdir();
      fs.mkdirSync(root, { recursive: true });
      // Real path: the server compares it with the resolved path of each copy.
      this.staging = fs.realpathSync(fs.mkdtempSync(path.join(root, 'soma-node-files-')));
    }
    return this.staging;
  }

  async prepare(server: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const key = BRIDGED_FILE_TOOLS[server]?.[tool];
    if (!key || typeof args[key] !== 'string') return args;
    return { ...args, [key]: await this.fetch(args[key] as string) };
  }

  /** Bring the node's file at `nodePath` here; resolves with the copy's path. */
  async fetch(nodePath: string): Promise<string> {
    const { options } = this;
    const inside = insideFolder(options.workDir, nodePath);
    if (!inside) throw new FileBridgeRefusedError(`${nodePath} is not inside this task's folder on the node`);
    if (!options.alive()) throw new FileBridgeRefusedError('the turn has ended');
    const dir = fs.mkdtempSync(path.join(this.stagingDir(), 'f-'));
    const target = path.join(dir, path.posix.basename(inside) || `file-${randomBytes(4).toString('hex')}`);
    const fd = fs.openSync(target, 'wx', 0o600);
    let received = 0;
    try {
      for (;;) {
        if (!options.alive()) throw new FileBridgeRefusedError('the turn has ended');
        const answer = await options.read({ path: inside, offset: received, length: MAX_FRAME_DATA_BYTES });
        const size = Number(answer.size);
        if (!Number.isSafeInteger(size) || size < 0) throw new FileBridgeRefusedError('the node gave no file size');
        if (size > this.maxBytes) {
          throw new FileBridgeRefusedError(`the file is ${size} bytes, over the ${this.maxBytes}-byte cap`);
        }
        const piece = fromWireData(answer.data ?? '');
        received += piece.length;
        if (received > size || received > this.maxBytes) {
          throw new FileBridgeRefusedError(`the node sent more than the file's ${size} bytes`);
        }
        fs.writeSync(fd, piece);
        if (received === size) break;
        if (piece.length === 0) throw new FileBridgeRefusedError('the node sent the file short');
      }
    } catch (error) {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    fs.closeSync(fd);
    return target;
  }

  /** The turn is over: every copy goes. */
  dispose(): void {
    if (this.staging) fs.rmSync(this.staging, { recursive: true, force: true });
    this.staging = undefined;
  }
}

/**
 * `relay` with `dir` among its server's upload roots, when it is a server the bridge brings files for (slack-mcp reads
 * `SOMA_UPLOAD_ROOTS`, or `SOMA_UPLOAD_EXTRA_ROOTS` when it runs unconfined): the copies are uploaded from there.
 */
export function withUploadRoot<
  T extends { readonly server: string; readonly config: Readonly<Record<string, unknown>> },
>(relay: T, dir: () => string): T {
  if (!BRIDGED_FILE_TOOLS[relay.server]) return relay;
  const env = (relay.config.env ?? {}) as Record<string, unknown>;
  const key =
    typeof env.SOMA_UPLOAD_ROOTS === 'string'
      ? 'SOMA_UPLOAD_ROOTS'
      : typeof env.SOMA_UPLOAD_EXTRA_ROOTS === 'string'
        ? 'SOMA_UPLOAD_EXTRA_ROOTS'
        : undefined;
  // No root list at all: the server confines nothing, the copy's path is enough.
  if (!key) return relay;
  let roots: unknown;
  try {
    roots = JSON.parse(env[key] as string);
  } catch {
    return relay;
  }
  if (!Array.isArray(roots)) return relay;
  return { ...relay, config: { ...relay.config, env: { ...env, [key]: JSON.stringify([...roots, dir()]) } } };
}
