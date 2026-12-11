/**
 * The node's side of the file bridge (#1532, .prd/42 §3 `rpc` · §4, R9): the main side asks for a piece of a file the
 * turn's CLI made (slack-mcp uploads it from there), with `rpc` `file-read {path, offset, length}` on the turn's data
 * connection. This node answers only for a regular file inside the turn's folder, one piece of at most
 * {@link MAX_FRAME_DATA_BYTES} at a time, with the file's size, so the main side can hold the whole file to its cap.
 *
 * "The turn's folder" is the folder itself, held open from the turn's start ({@link pinTurnFolder}) — not its path:
 * every read starts from that open folder, wherever it is now, and goes down one step at a time, each step opened
 * relative to the one before and never through a link (a helper process does it, {@link readAnchored}: Node has no
 * `openat`/`fchdir`). So a path whose folder was moved away and replaced (by a link, or by another folder, even put back
 * between two looks) reads only what is in the turn's own folder, and a link anywhere on the way down is refused.
 * Only a regular file is opened (a FIFO, a device, a socket never is — opening one can wait forever), not blocking,
 * and it must still be one once open. Anything else — or not being able to tell — is a refusal.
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

/** A turn's folder, held open for the turn's life: the paths a file of it is asked by, and the open folder itself. */
export interface TurnFolder {
  /** The folder's path as the turn was given it, and its real path: an asked path must be below one of them. */
  readonly given: string;
  readonly path: string;
  /** The folder, open: every read starts from it, wherever it is now. */
  readonly fd: number;
}

/** Hold the turn's folder open now (the turn's start). Throws when it is not a folder. Release it at the turn's end. */
export function pinTurnFolder(workDir: string): TurnFolder {
  const real = fs.realpathSync.native(workDir);
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new TurnFileRefusedError('the task folder is not a folder');
  }
  return { given: path.resolve(workDir), path: real, fd };
}

/**
 * RN-9 (#1540, review K3) — hold the turn's folder from a descriptor the caller holds already (the checkout that passed
 * the node's check): a copy of that very folder (`/dev/fd/<n>` — the same open folder, not its path again), whatever
 * `workDir` names by now. Throws when the copy is not that folder.
 */
export function pinHeldTurnFolder(workDir: string, heldFd: number): TurnFolder {
  let fd: number;
  try {
    fd = fs.openSync(`/dev/fd/${heldFd}`, fs.constants.O_RDONLY);
  } catch {
    throw new TurnFileRefusedError('the task folder could not be held');
  }
  try {
    const held = fs.fstatSync(heldFd);
    const copy = fs.fstatSync(fd);
    if (!copy.isDirectory() || copy.dev !== held.dev || copy.ino !== held.ino) {
      throw new TurnFileRefusedError('the task folder is not the one held');
    }
  } catch (error) {
    fs.closeSync(fd);
    throw error instanceof TurnFileRefusedError ? error : new TurnFileRefusedError('the task folder could not be held');
  }
  return { given: path.resolve(workDir), path: path.resolve(workDir), fd };
}

/** The turn is over: its folder is not held any more. */
export function releaseTurnFolder(folder: TurnFolder): void {
  try {
    fs.closeSync(folder.fd);
  } catch {
    // Already closed.
  }
}

/** The program that reads from the open folder: Apple's (and every Linux's) perl, which has `fchdir`. */
const PERL = '/usr/bin/perl';
/**
 * Read `length` bytes at `offset` of the file `parts` names below the folder open as fd 3: change into that open folder
 * (`fchdir`), then into each folder step opened relative to the last with `O_DIRECTORY|O_NOFOLLOW`; the last step must
 * be a regular file by `lstat` before it is opened (`O_NOFOLLOW|O_NONBLOCK`) and by `fstat` after — and, when `single`
 * is 1 (RN-7's reads of a card folder), have one name only (a hard link to a file elsewhere is that file). Prints the
 * file's size, a newline, and the bytes. Each refusal is its own exit code.
 */
const ANCHORED_READ = `use strict;
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK O_DIRECTORY S_ISREG);
my ($offset, $length, $single, @parts) = @ARGV;
open(my $root, '<&=', 3) or exit 10;
chdir($root) or exit 10;
my $last = pop @parts;
defined $last or exit 13;
for my $p (@parts) {
  sysopen(my $d, $p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or exit 12;
  chdir($d) or exit 12;
  close($d);
}
my @l = lstat($last) or exit 13;
S_ISREG($l[2]) or exit 14;
sysopen(my $f, $last, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or exit 15;
my @s = stat($f) or exit 15;
S_ISREG($s[2]) or exit 14;
exit 17 if $single && $s[3] != 1;
my $size = $s[7];
my $want = $size - $offset;
$want = $length if $want > $length;
$want = 0 if $want < 0;
my $buf = '';
if ($want > 0) {
  sysseek($f, $offset, 0) or exit 16;
  while (length($buf) < $want) {
    my $n = sysread($f, $buf, $want - length($buf), length($buf));
    exit 16 unless defined $n;
    last if $n == 0;
  }
}
binmode(STDOUT);
print STDOUT $size, "\\n", $buf;
exit 0;
`;
const REFUSALS: Readonly<Record<number, string>> = {
  10: 'the task folder could not be reached',
  12: 'the path leaves the task folder',
  13: 'no such file in the task folder',
  14: 'not a regular file',
  15: 'the file could not be opened',
  16: 'the file could not be read',
  17: 'the file has more than one name (a hard link)',
};
/** How long one read may take before it is refused. */
export const ANCHORED_READ_TIMEOUT_MS = 10_000;

/**
 * One piece of the file `parts` names below the open folder `fd`: its size and the bytes (see {@link ANCHORED_READ}).
 * `singleName` refuses a file with more than one name.
 */
export function readAnchored(
  fd: number,
  parts: readonly string[],
  offset: number,
  length: number,
  options: { readonly singleName?: boolean } = {},
): Promise<{ size: number; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const args = [String(offset), String(length), options.singleName ? '1' : '0', ...parts];
    const child = spawn(PERL, ['-e', ANCHORED_READ, '--', ...args], {
      stdio: ['ignore', 'pipe', 'ignore', fd],
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), ANCHORED_READ_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => {
      clearTimeout(timer);
      reject(new TurnFileRefusedError('the task folder could not be read on this node'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      const newline = out.indexOf(0x0a);
      const size = newline > 0 ? Number(out.subarray(0, newline).toString('ascii')) : Number.NaN;
      if (code !== 0 || !Number.isSafeInteger(size) || size < 0) {
        reject(new TurnFileRefusedError(REFUSALS[code ?? -1] ?? 'the file could not be read'));
        return;
      }
      resolve({ size, data: out.subarray(newline + 1) });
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

/** The steps from the turn's folder to `asked` (absolute, normalised), below its given or its real path — or a refusal. */
function stepsBelow(folder: TurnFolder, asked: string): string[] {
  for (const root of new Set([folder.given, folder.path])) {
    const relative = path.relative(root, asked);
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep);
  }
  throw new TurnFileRefusedError('the file is not inside the task folder');
}

/** One piece of the file `params.path` names inside `folder`: its size, the piece (base64), and whether it is the last. */
export async function readTurnFile(
  folder: TurnFolder,
  params: Readonly<Record<string, string>>,
): Promise<{ size: string; data: string; eof: string }> {
  const asked = params.path;
  if (typeof asked !== 'string' || !path.isAbsolute(asked) || asked.includes('\0')) {
    throw new TurnFileRefusedError('the path must be absolute');
  }
  const offset = count(params.offset, 'offset', Number.MAX_SAFE_INTEGER);
  const length = count(params.length, 'length', MAX_FRAME_DATA_BYTES);
  const { size, data } = await readAnchored(folder.fd, stepsBelow(folder, path.normalize(asked)), offset, length);
  return {
    size: String(size),
    data: toWireData(data),
    eof: offset + data.length >= size ? '1' : '0',
  };
}
