/**
 * Atomic JSON state store helper — the single implementation named by
 * `rules/config.md` §절대규칙 3–4:
 *
 *   3. JSON 상태 저장은 원자적이어야 한다 (temp write → renameSync).
 *   4. 로드 실패를 조용히 빈값으로 떨어뜨리지 않는다 (WARN + `.bak` 폴백).
 *
 * The pattern is the one already proven in
 * `somalib/permission/mcp-tool-grant-store.ts:119-121` (temp +
 * rename), with three differences that the rule asks for and that store does
 * not provide: a shared entry point, a `.bak` generation of the last
 * *validated* content, and a loader that refuses to report an empty store when
 * the data is merely unreadable (that store's `loadGrants` resets to `{}` on
 * error — `mcp-tool-grant-store.ts:109-110` — which is exactly the silent data
 * loss rule 4 forbids, so it is deliberately not copied here).
 *
 * Scope of the durability claim — deliberately narrow. The payload is written
 * to a temp file and `fsync`ed before the rename, so a concurrent reader of
 * the live path never observes a half-written file: it sees either the whole
 * old generation or the whole new one. That is the *only* guarantee claimed.
 * It is NOT crash-safety: `fsync(2)` on macOS flushes to the drive, not
 * necessarily through its write cache (that needs `F_FULLFSYNC`), and the
 * containing directory is never fsynced, so a power loss can still lose the
 * rename. Read this as "no torn live file, no silent loss", nothing more.
 *
 * Known residual: a process killed between the temp write and the rename
 * leaves a `<file>.<pid>.<hex>.tmp` orphan behind. This module does not reap
 * them — a sweeper cannot tell a dead process's orphan from another live
 * process's in-flight temp, and deleting the latter would break the very
 * atomicity this helper exists for. Orphans are inert (never read, never
 * renamed into place); cleaning them up is an ops/store-owner decision.
 *
 * Everything is synchronous on purpose: callers mutate in-memory state and
 * persist it inside a single same-process transaction, and an `await` in the
 * middle of that is an interleaving hazard, not a performance win.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Logger } from './logger';

const logger = new Logger('atomic-json');

/** Owner-only: these files hold user messages and grants, not public config. */
const FILE_MODE = 0o600;

/** WARN sink. Defaults to the package logger; stores may pass their own. */
export type WarnFn = (message: string, detail?: unknown) => void;

export interface AtomicWriteJsonOptions {
  /**
   * Validates the *previous* live content before it is promoted to `.bak`.
   * Return `false` (or throw) to keep the existing backup instead. Syntax is
   * always checked; pass this when the store's schema matters too, so that a
   * structurally broken live file cannot displace a healthy backup.
   */
  validatePrevious?: (parsed: unknown) => boolean;
  warn?: WarnFn;
}

export interface ReadJsonWithBackupOptions {
  warn?: WarnFn;
}

function defaultWarn(message: string, detail?: unknown): void {
  logger.warn(message, detail);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function backupPath(filePath: string): string {
  return `${filePath}.bak`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Persist `value` as JSON at `filePath`.
 *
 * Order of operations:
 *   1. serialize (a value that cannot be stringified throws before any I/O);
 *   2. `mkdir -p` the parent;
 *   3. promote the previous live content to `.bak` *if it is valid*;
 *   4. temp write → fsync → rename over the live path.
 *
 * Steps 2–3 do touch the filesystem before step 4 — the parent directory may
 * be created and `<file>.bak` may be replaced even on a call that later throws.
 * Both are additive and idempotent; the invariant is narrower and is about the
 * **live path only**: `filePath` changes exactly once, at the final rename, and
 * on any failure it is left byte-identical to what it was, the temp file is
 * removed, and the error is thrown (never swallowed into a silent no-op).
 */
export function atomicWriteJson(filePath: string, value: unknown, options: AtomicWriteJsonOptions = {}): void {
  const warn = options.warn ?? defaultWarn;
  const serialized = serialize(filePath, value);

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  promotePreviousToBackup(filePath, options.validatePrevious, warn);
  writeFileAtomic(filePath, serialized);
}

/** The file a process wrote last at a path, so it can tell its own file from one somebody else touched. */
interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** path → the file {@link atomicWriteJsonPieces} put there, whose content its caller had checked. */
const checkedFiles = new Map<string, FileIdentity>();

function identityOf(filePath: string): FileIdentity | undefined {
  try {
    const { dev, ino, size, mtimeMs } = fs.lstatSync(filePath);
    return { dev, ino, size, mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * {@link atomicWriteJson} for a store that is large and written often: the JSON text comes in pieces, so no string
 * ever holds the whole file, and the previous generation is not read back when this process wrote it.
 *
 * The caller vouches for the text: its pieces joined are one valid JSON document that passes `validatePrevious`. That
 * is what lets the next write promote the file to `.bak` unread. It does so only while the live file is still the very
 * file written here (same inode, size and mtime). Any other file — the first write of a process, an operator's edit,
 * a restore — is read and checked as {@link atomicWriteJson} does.
 */
export function atomicWriteJsonPieces(
  filePath: string,
  pieces: Iterable<string>,
  options: AtomicWriteJsonOptions = {},
): void {
  const warn = options.warn ?? defaultWarn;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // The new file is whole before the old ones are touched: a value that cannot be written costs no generation.
  const staged = stageFile(filePath, pieces);
  let previous: string | undefined;
  try {
    previous = holdCheckedFile(filePath);
    if (!previous) promotePreviousToBackup(filePath, options.validatePrevious, warn);
    fs.renameSync(staged, filePath);
  } catch (error) {
    removeStaged(staged);
    if (previous) removeStaged(previous);
    throw writeError(filePath, error);
  }
  const written = identityOf(filePath);
  if (written) checkedFiles.set(filePath, written);
  else checkedFiles.delete(filePath);
  if (!previous) return;
  // Only now: while both names were one file, an edit of the live file would have reached the backup too. The value is
  // saved, so from here nothing may tell the caller it is not.
  try {
    fs.renameSync(previous, backupPath(filePath));
  } catch (error) {
    removeStaged(previous);
    warn(`atomic-json: ${filePath} is saved, but its backup is still an older one`, describeError(error));
  }
}

/**
 * A second name for the live file, to become `.bak` once the live file is replaced. `undefined` when the live file is
 * not the one this process wrote, or the filesystem has no hard links: then it is read and copied.
 */
function holdCheckedFile(filePath: string): string | undefined {
  const known = checkedFiles.get(filePath);
  if (!known) return undefined;
  const held = tempPathFor(backupPath(filePath));
  try {
    fs.linkSync(filePath, held);
  } catch {
    return undefined;
  }
  const file = identityOf(held); // the name just made, so nothing can be swapped in after the look
  if (file?.dev === known.dev && file.ino === known.ino && file.size === known.size && file.mtimeMs === known.mtimeMs) {
    return held;
  }
  removeStaged(held);
  return undefined;
}

const PIECE_BUFFER_BYTES = 64 * 1024;

/** Write text pieces to an open file through one small buffer. */
export function writeTextPieces(fd: number, pieces: Iterable<string>): void {
  const buffer = Buffer.allocUnsafe(PIECE_BUFFER_BYTES);
  let used = 0;
  const flush = (): void => {
    if (used > 0) fs.writeFileSync(fd, buffer.subarray(0, used));
    used = 0;
  };
  for (const piece of pieces) {
    const bytes = Buffer.byteLength(piece, 'utf-8');
    if (used + bytes > buffer.length) flush();
    if (bytes > buffer.length) fs.writeFileSync(fd, piece, 'utf-8');
    else used += buffer.write(piece, used, 'utf-8');
  }
  flush();
}

/** `values` as the text of one JSON array, a value a line. `undefined` in the list is written as `null`, as JSON does. */
export function* jsonArrayPieces(values: Iterable<unknown>): Generator<string> {
  let first = true;
  for (const value of values) {
    yield `${first ? '[\n' : ',\n'}${JSON.stringify(value) ?? 'null'}`;
    first = false;
  }
  yield first ? '[]' : '\n]';
}

function serialize(filePath: string, value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value, null, 2);
  } catch (error) {
    throw new Error(`atomic-json: cannot serialize value for ${filePath}: ${describeError(error)}`);
  }
  if (json === undefined) {
    throw new Error(`atomic-json: value for ${filePath} is not JSON-serializable`);
  }
  return `${json}\n`;
}

/**
 * Copy the current live file to `<file>.bak`, but only when it is usable.
 *
 * A corrupt live file (truncated by a crash, wrong schema) must never replace
 * a healthy backup — that would destroy the only remaining good generation.
 * A missing live file (first write) is not an error.
 */
function promotePreviousToBackup(
  filePath: string,
  validatePrevious: ((parsed: unknown) => boolean) | undefined,
  warn: WarnFn,
): void {
  let previous: string;
  try {
    previous = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (isMissing(error)) return;
    throw new Error(`atomic-json: cannot read ${filePath} before backup: ${describeError(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(previous);
  } catch (error) {
    warn(`atomic-json: keeping existing backup — live file ${filePath} is not valid JSON`, describeError(error));
    return;
  }

  if (validatePrevious) {
    let accepted = false;
    try {
      accepted = validatePrevious(parsed);
    } catch (error) {
      warn(`atomic-json: keeping existing backup — validator rejected ${filePath}`, describeError(error));
      return;
    }
    if (!accepted) {
      warn(`atomic-json: keeping existing backup — validator rejected ${filePath}`);
      return;
    }
  }

  writeFileAtomic(backupPath(filePath), previous);
}

function tempPathFor(target: string): string {
  return `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

function writeError(target: string, error: unknown): Error {
  return new Error(`atomic-json: failed to write ${target}: ${describeError(error)}`);
}

/** Write `contents` beside `target`, flushed. The caller renames the file it gets over `target`. */
function stageFile(target: string, contents: string | Iterable<string>): string {
  const tempPath = tempPathFor(target);
  let fd: number | undefined;
  try {
    // 'wx' + a unique name: a collision is a bug, not something to overwrite.
    fd = fs.openSync(tempPath, 'wx', FILE_MODE);
    if (typeof contents === 'string') fs.writeFileSync(fd, contents, 'utf-8');
    else writeTextPieces(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    return tempPath;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort: the write already failed */
      }
    }
    removeStaged(tempPath);
    throw writeError(target, error);
  }
}

function removeStaged(tempPath: string): void {
  try {
    fs.unlinkSync(tempPath);
  } catch {
    /* best-effort: temp may not exist */
  }
}

function writeFileAtomic(target: string, contents: string): void {
  const tempPath = stageFile(target, contents);
  try {
    fs.renameSync(tempPath, target);
  } catch (error) {
    removeStaged(tempPath);
    throw writeError(target, error);
  }
}

type Candidate<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'missing' }
  | { kind: 'invalid'; reason: string; readFailed: boolean };

/**
 * Thrown by readJsonWithBackup when neither copy is usable. `code` tells a
 * caller WHY without parsing the message (which can embed file content):
 *   - `ATOMIC_JSON_UNREADABLE`: a copy could not be read at all (an I/O error
 *     such as EACCES/EIO/EISDIR) — possibly transient, worth retrying;
 *   - `ATOMIC_JSON_UNUSABLE`: every existing copy was read and found invalid
 *     (not JSON, or rejected by `validate`) — it stays that way until repaired.
 */
export class JsonStoreUnusableError extends Error {
  readonly code: 'ATOMIC_JSON_UNREADABLE' | 'ATOMIC_JSON_UNUSABLE';
  constructor(message: string, readFailed: boolean) {
    super(message);
    this.name = 'JsonStoreUnusableError';
    this.code = readFailed ? 'ATOMIC_JSON_UNREADABLE' : 'ATOMIC_JSON_UNUSABLE';
  }
}

/**
 * Load JSON state, falling back to `<file>.bak` with a WARN.
 *
 * Returns `undefined` **only** for a genuinely new store — live and backup
 * both absent. Anything else that cannot be parsed or validated throws, so a
 * caller can never mistake "unreadable" for "empty" (an empty queue rendered
 * to a user is indistinguishable from "my message vanished").
 *
 * `validate` is the store's schema gate: throw (or let a destructure throw) on
 * anything unusable. Reading never writes — a damaged live file is left in
 * place for inspection and is not repaired from the backup.
 */
export function readJsonWithBackup<T>(
  filePath: string,
  validate: (raw: unknown) => T,
  options: ReadJsonWithBackupOptions = {},
): T | undefined {
  const warn = options.warn ?? defaultWarn;
  const live = loadCandidate(filePath, validate);
  if (live.kind === 'ok') return live.value;

  const bak = backupPath(filePath);
  const backup = loadCandidate(bak, validate);

  if (live.kind === 'missing' && backup.kind === 'missing') {
    return undefined;
  }

  if (backup.kind === 'ok') {
    const why = live.kind === 'missing' ? 'is missing' : `is unusable (${live.reason})`;
    warn(`atomic-json: live file ${filePath} ${why} — falling back to ${bak}`);
    return backup.value;
  }

  const liveReason = live.kind === 'missing' ? 'missing' : live.reason;
  const backupReason = backup.kind === 'missing' ? 'missing' : backup.reason;
  const readFailed = (live.kind === 'invalid' && live.readFailed) || (backup.kind === 'invalid' && backup.readFailed);
  throw new JsonStoreUnusableError(
    `atomic-json: ${filePath} is unusable (${liveReason}) and backup ${bak} is unusable (${backupReason}) — ` +
      'refusing to report an empty store',
    readFailed,
  );
}

function loadCandidate<T>(filePath: string, validate: (raw: unknown) => T): Candidate<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (isMissing(error)) return { kind: 'missing' };
    return { kind: 'invalid', reason: `unreadable: ${describeError(error)}`, readFailed: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: 'invalid', reason: `invalid JSON: ${describeError(error)}`, readFailed: false };
  }

  try {
    return { kind: 'ok', value: validate(parsed) };
  } catch (error) {
    return { kind: 'invalid', reason: `failed validation: ${describeError(error)}`, readFailed: false };
  }
}
