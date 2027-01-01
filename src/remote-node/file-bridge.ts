/**
 * The file bridge of a node turn (#1532, .prd/42 §3 `rpc` · §4, R9): a tool that sends a file to Slack (slack-mcp
 * `send_file` · `send_media`, and `post_channel_message` for a text) names a path on the node — the session's folder there — while the server runs in the bot,
 * on the main side. Before the call runs (`sdk-mcp-gate.ts`), the bridge brings that file over the turn's data connection (`rpc`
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
import { MAX_TEXT_FILE_BYTES } from '@soma/mcp-server-slack-mcp';
import { fromWireData, MAX_FRAME_DATA_BYTES } from '@soma/remote-node/frames';

/** The largest file the bridge brings over: slack-mcp's own upload cap (1 GiB, R9). */
export const MAX_BRIDGED_FILE_BYTES = 1_073_741_824;

/** The tools that take a file from the node: the argument that names it, and how large it may be when not any size. */
export const BRIDGED_FILE_TOOLS: Readonly<
  Record<string, Readonly<Record<string, { readonly arg: string; readonly maxBytes?: number }>>>
> = {
  'slack-mcp': {
    send_file: { arg: 'file_path' },
    send_media: { arg: 'file_path' },
    post_channel_message: { arg: 'text_file', maxBytes: MAX_TEXT_FILE_BYTES },
  },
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

export class FileBridge {
  private staging: string | undefined;
  private readonly maxBytes: number;

  constructor(private readonly options: FileBridgeOptions) {
    this.maxBytes = options.maxBytes ?? MAX_BRIDGED_FILE_BYTES;
  }

  /** The folder the copies go to (made on first use) — an upload root of the server that sends them. */
  stagingDir(): string {
    if (!this.staging) {
      const root = this.options.stagingRoot ?? os.tmpdir();
      fs.mkdirSync(root, { recursive: true });
      // Real path: the server compares it with the resolved path of each copy.
      this.staging = fs.realpathSync(fs.mkdtempSync(path.join(root, 'soma-node-files-')));
    }
    return this.staging;
  }

  /** `args` as the tool can use them here: with the copy's path in place of the node's, for a tool that takes a file. */
  async prepare(server: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const takes = BRIDGED_FILE_TOOLS[server]?.[tool];
    const named = takes && args[takes.arg];
    if (!takes || named === undefined) return args;
    // Passed on as it is, the server could still read it as a path: one of this host's.
    if (typeof named !== 'string') throw new FileBridgeRefusedError(`${takes.arg} must be a path`);
    return { ...args, [takes.arg]: await this.fetch(named, takes.maxBytes) };
  }

  /** Bring the node's file at `nodePath` here, of `atMost` bytes; resolves with the copy's path. */
  async fetch(nodePath: string, atMost = this.maxBytes): Promise<string> {
    const { options } = this;
    const maxBytes = Math.min(atMost, this.maxBytes);
    const inside = insideFolder(options.workDir, nodePath);
    if (!inside) throw new FileBridgeRefusedError(`${nodePath} is not inside this task's folder on the node`);
    if (!options.alive()) throw new FileBridgeRefusedError('the turn has ended');
    const dir = fs.mkdtempSync(path.join(this.stagingDir(), 'f-'));
    const target = path.join(dir, path.posix.basename(inside) || `file-${randomBytes(4).toString('hex')}`);
    const fd = fs.openSync(target, 'wx', 0o600);
    let received = 0;
    let first: number | undefined;
    try {
      for (;;) {
        if (!options.alive()) throw new FileBridgeRefusedError('the turn has ended');
        const answer = await options.read({ path: inside, offset: received, length: MAX_FRAME_DATA_BYTES });
        const size = Number(answer.size);
        if (!Number.isSafeInteger(size) || size < 0) throw new FileBridgeRefusedError('the node gave no file size');
        if (size > maxBytes) {
          throw new FileBridgeRefusedError(`the file is ${size} bytes, over the ${maxBytes}-byte cap`);
        }
        // The node opens the file anew for every piece: of another size, it is another file by now.
        first ??= size;
        if (size !== first) throw new FileBridgeRefusedError('the file changed while it was read');
        const piece = fromWireData(answer.data ?? '');
        received += piece.length;
        if (received > size || received > maxBytes) {
          throw new FileBridgeRefusedError(`the node sent more than the file's ${size} bytes`);
        }
        // All of it, or an error: `writeSync` may write a part and say so.
        fs.writeFileSync(fd, piece);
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
