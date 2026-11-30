/**
 * The node's side of the file bridge (#1532, .prd/42 §3 `rpc` · §4, R9): the main side asks for a piece of a file the
 * turn's CLI made (slack-mcp uploads it from there), with `rpc` `file-read {path, offset, length}` on the turn's data
 * connection. This node answers only for a regular file inside the turn's folder, one piece of at most
 * {@link MAX_FRAME_DATA_BYTES} at a time, with the file's size, so the main side can hold the whole file to its cap.
 *
 * "Inside the turn's folder" is fixed when the turn starts ({@link pinTurnFolder}): the folder's real path and its
 * identity (device, inode). A path asked for later is resolved on this disk (links followed) and must lead below that
 * real path. Before the open, the path is looked at without following its last link: only a regular file is opened
 * (a FIFO, a device, a socket never is — opening one can wait forever, and this runs on the agent's one thread), and
 * then not blocking, not following a link. After the open, the OS says where the opened file lies
 * ({@link openFilePath} — of the open descriptor, not of a path looked at again step by step, which a parent swapped
 * between two steps can fool): that place must be below the pinned folder, hold the very file opened, and the folder
 * must still be the one the turn started in. Anything else — or not being able to tell — is a refusal.
 */
import { spawn } from 'node:child_process';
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
  const real = fs.realpathSync.native(workDir);
  const stat = fs.lstatSync(real);
  if (!stat.isDirectory()) throw new TurnFileRefusedError('the task folder is not a folder');
  return { path: real, dev: stat.dev, ino: stat.ino };
}

/** Apple's perl: macOS gives Node no `fcntl`, and `F_GETPATH` (50) is how it tells an open descriptor's path. */
const DARWIN_PERL = '/usr/bin/perl';
const F_GETPATH_SCRIPT =
  'open(my $fh, "<&=3") or exit 2; my $buf = "\\0" x 1024; fcntl($fh, 50, $buf) or exit 3; $buf =~ s/\\0.*\\z//s; print $buf;';
/** How long telling an open file's path may take before the read is refused. */
export const OPEN_FILE_PATH_TIMEOUT_MS = 10_000;

/**
 * Where the OS says the open file `fd` lies now: Linux `/proc/self/fd/<fd>`, macOS `fcntl(F_GETPATH)` (through Apple's
 * perl, the descriptor handed to it as its fd 3). Rejects on any other system, and on any failure.
 */
export function openFilePath(fd: number): Promise<string> {
  if (process.platform === 'linux') return Promise.resolve(fs.readlinkSync(`/proc/self/fd/${fd}`));
  if (process.platform !== 'darwin')
    return Promise.reject(new Error(`no way to tell an open file's path on ${process.platform}`));
  return new Promise((resolve, reject) => {
    const child = spawn(DARWIN_PERL, ['-e', F_GETPATH_SCRIPT], { stdio: ['ignore', 'pipe', 'ignore', fd] });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), OPEN_FILE_PATH_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const where = Buffer.concat(chunks).toString('utf8');
      if (code === 0 && path.isAbsolute(where)) resolve(where);
      else reject(new Error(`F_GETPATH failed (${code})`));
    });
  });
}

function count(value: string | undefined, what: string, max: number): number {
  const n = Number(value);
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > max) {
    throw new TurnFileRefusedError(`${what} must be a whole number up to ${max}`);
  }
  return n;
}

/** `candidate` is below `root` (both real paths). */
function below(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * The open file `fd` (`stat` its `fstat`) lies below the pinned folder by the OS's own account, is the file at that
 * place, and the folder is the one the turn started in — or a refusal.
 */
async function assertOpenedInside(folder: TurnFolder, fd: number, stat: fs.Stats): Promise<void> {
  let where: string;
  let there: fs.Stats;
  let top: fs.Stats;
  try {
    where = fs.realpathSync.native(await openFilePath(fd));
    there = fs.statSync(where);
    top = fs.lstatSync(folder.path);
  } catch {
    throw new TurnFileRefusedError('where the opened file lies could not be told');
  }
  if (!below(folder.path, where)) throw new TurnFileRefusedError('the opened file is not inside the task folder');
  if (there.dev !== stat.dev || there.ino !== stat.ino || top.dev !== folder.dev || top.ino !== folder.ino) {
    throw new TurnFileRefusedError('the file changed while it was opened');
  }
}

/** One piece of the file `params.path` names inside `folder`: its size, the piece (base64), and whether it is the last. */
export async function readTurnFile(
  folder: TurnFolder,
  params: Readonly<Record<string, string>>,
): Promise<{ size: string; data: string; eof: string }> {
  const asked = params.path;
  if (typeof asked !== 'string' || !path.isAbsolute(asked)) throw new TurnFileRefusedError('the path must be absolute');
  const offset = count(params.offset, 'offset', Number.MAX_SAFE_INTEGER);
  const length = count(params.length, 'length', MAX_FRAME_DATA_BYTES);
  let real: string;
  let before: fs.Stats;
  try {
    real = fs.realpathSync.native(asked);
    before = fs.lstatSync(real);
  } catch {
    throw new TurnFileRefusedError('no such file in the task folder');
  }
  if (!below(folder.path, real)) throw new TurnFileRefusedError('the file is not inside the task folder');
  if (!before.isFile()) throw new TurnFileRefusedError('not a regular file');
  // Not blocking, not following a link: what is there now may have changed since the look above.
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw new TurnFileRefusedError('the file could not be opened');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new TurnFileRefusedError('not a regular file');
    await assertOpenedInside(folder, fd, stat);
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
