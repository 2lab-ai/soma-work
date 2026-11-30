/**
 * The node's side of the file bridge (#1532, .prd/42 §3 `rpc` · §4, R9): the main side asks for a piece of a file the
 * turn's CLI made (slack-mcp uploads it from there), with `rpc` `file-read {path, offset, length}` on the turn's data
 * connection. This node answers only for a regular file inside the turn's folder — the path resolved on this disk
 * (links followed), never outside it — one piece of at most {@link MAX_FRAME_DATA_BYTES} at a time, with the file's
 * size, so the main side can hold the whole file to its cap.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAX_FRAME_DATA_BYTES, toWireData } from '@soma/remote-node/frames';

export class TurnFileRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnFileRefusedError';
  }
}

function count(value: string | undefined, what: string, max: number): number {
  const n = Number(value);
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > max) {
    throw new TurnFileRefusedError(`${what} must be a whole number up to ${max}`);
  }
  return n;
}

/** One piece of the file `params.path` names inside `workDir`: its size, the piece (base64), and whether it is the last. */
export function readTurnFile(
  workDir: string,
  params: Readonly<Record<string, string>>,
): { size: string; data: string; eof: string } {
  const asked = params.path;
  if (typeof asked !== 'string' || !path.isAbsolute(asked)) throw new TurnFileRefusedError('the path must be absolute');
  const offset = count(params.offset, 'offset', Number.MAX_SAFE_INTEGER);
  const length = count(params.length, 'length', MAX_FRAME_DATA_BYTES);
  let root: string;
  let real: string;
  try {
    root = fs.realpathSync(workDir);
    real = fs.realpathSync(asked);
  } catch {
    throw new TurnFileRefusedError('no such file in the task folder');
  }
  const relative = path.relative(root, real);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new TurnFileRefusedError('the file is not inside the task folder');
  }
  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new TurnFileRefusedError('not a regular file');
    const piece = Buffer.alloc(Math.max(0, Math.min(length, stat.size - offset)));
    const read = piece.length > 0 ? fs.readSync(fd, piece, 0, piece.length, offset) : 0;
    return {
      size: String(stat.size),
      data: toWireData(piece.subarray(0, read)),
      eof: offset + read >= stat.size ? '1' : '0',
    };
  } finally {
    fs.closeSync(fd);
  }
}
