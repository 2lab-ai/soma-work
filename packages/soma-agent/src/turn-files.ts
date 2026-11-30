/**
 * The node's side of the file bridge (#1532, .prd/42 §3 `rpc` · §4, R9): the main side asks for a piece of a file the
 * turn's CLI made (slack-mcp uploads it from there), with `rpc` `file-read {path, offset, length}` on the turn's data
 * connection. This node answers only for a regular file inside the turn's folder, one piece of at most
 * {@link MAX_FRAME_DATA_BYTES} at a time, with the file's size, so the main side can hold the whole file to its cap.
 *
 * "Inside the turn's folder" is fixed when the turn starts ({@link pinTurnFolder}): the folder's real path and its
 * identity (device, inode). A path asked for later is resolved on this disk (links followed) and must lead below that
 * real path; every step from the folder down is then looked at without following links — the folder must still be
 * the same one, each step a real folder, the last a regular file — before the file is opened (a FIFO, a device, a
 * socket is never opened: opening one can wait forever, and this runs on the agent's one thread), and again after:
 * the file opened must be the very one at that place now. A folder swapped for a link (or for another folder) during
 * the turn, or a step that became a link, is refused.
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

/** A turn's folder as it was when the turn started: its real path and its identity. */
export interface TurnFolder {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/** Fix the turn's folder now (the turn's start): its real path and its identity. Throws when it is not a folder. */
export function pinTurnFolder(workDir: string): TurnFolder {
  const real = fs.realpathSync(workDir);
  const stat = fs.lstatSync(real);
  if (!stat.isDirectory()) throw new TurnFileRefusedError('the task folder is not a folder');
  return { path: real, dev: stat.dev, ino: stat.ino };
}

function count(value: string | undefined, what: string, max: number): number {
  const n = Number(value);
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > max) {
    throw new TurnFileRefusedError(`${what} must be a whole number up to ${max}`);
  }
  return n;
}

function lstatOrRefuse(file: string): fs.Stats {
  try {
    return fs.lstatSync(file);
  } catch {
    throw new TurnFileRefusedError('no such file in the task folder');
  }
}

/**
 * The steps from the pinned folder to `parts`, looked at without following a link: the folder is still the one the
 * turn started in, each step but the last a real folder, the last a regular file. Its stat, or a refusal.
 */
function walk(folder: TurnFolder, parts: readonly string[]): fs.Stats {
  const top = lstatOrRefuse(folder.path);
  if (top.dev !== folder.dev || top.ino !== folder.ino) {
    throw new TurnFileRefusedError('the task folder is not the one this turn started in');
  }
  let at = folder.path;
  let stat = top;
  parts.forEach((part, index) => {
    at = path.join(at, part);
    stat = lstatOrRefuse(at);
    const last = index === parts.length - 1;
    if (last && !stat.isFile()) throw new TurnFileRefusedError('not a regular file');
    if (!last && !stat.isDirectory()) throw new TurnFileRefusedError('the path leaves the task folder');
  });
  return stat;
}

/** One piece of the file `params.path` names inside `folder`: its size, the piece (base64), and whether it is the last. */
export function readTurnFile(
  folder: TurnFolder,
  params: Readonly<Record<string, string>>,
): { size: string; data: string; eof: string } {
  const asked = params.path;
  if (typeof asked !== 'string' || !path.isAbsolute(asked)) throw new TurnFileRefusedError('the path must be absolute');
  const offset = count(params.offset, 'offset', Number.MAX_SAFE_INTEGER);
  const length = count(params.length, 'length', MAX_FRAME_DATA_BYTES);
  let real: string;
  try {
    real = fs.realpathSync(asked);
  } catch {
    throw new TurnFileRefusedError('no such file in the task folder');
  }
  const relative = path.relative(folder.path, real);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new TurnFileRefusedError('the file is not inside the task folder');
  }
  const parts = relative.split(path.sep);
  walk(folder, parts);
  // Not blocking, not following a link: what is there now may have changed since the look above.
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw new TurnFileRefusedError('the file could not be opened');
  }
  try {
    // The file opened is the regular file at that place below the turn's folder now (the walk again, and the same
    // identity) — not one reached through a swap, not a FIFO put there since.
    const stat = fs.fstatSync(fd);
    const there = walk(folder, parts);
    if (there.dev !== stat.dev || there.ino !== stat.ino) {
      throw new TurnFileRefusedError('the file changed while it was opened');
    }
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
