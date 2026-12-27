/**
 * What is on disk behind `sessions.json`: reading it when it is damaged, and its backup.
 *
 * Every live session is in this one file, so a load failure must cost the damaged part only and must never be read as
 * "no sessions" — the next save would write that over the file (rules/config.md §4). A damaged file is first kept
 * beside itself (`sessions.json.damaged-<hash>`); then its whole records are used, and the sessions it no longer names
 * come from `sessions.json.bak`.
 *
 * Not the shared `atomicWriteJson` helpers: they read, check and back up the previous file, and fsync, on every call,
 * for a file of megabytes that is saved many times a minute on the event loop. The backup here is written at most once
 * per interval, as a copy of the file that was just saved, and only the save that renews it is flushed to disk.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fsyncDir } from '@soma/common/atomic-write';
import { Logger } from '../logger';

const logger = new Logger('SessionsFile');

const SESSIONS_BACKUP_INTERVAL_MS = 5 * 60_000;

export interface SessionsFileRead {
  /** Objects as they are on disk, nothing in them checked: the caller restores each one. */
  records: object[];
  /** The live file's text, when it is whole. Neither this nor `damaged`: there is no file and no backup. */
  text?: string;
  /** The live file was missing beside a backup, unreadable, or not a whole list of records. */
  damaged: boolean;
  /** Damaged files that could not be kept beside themselves: nothing may be written over them yet. */
  unkept: string[];
}

type Copy =
  | { state: 'missing' }
  | { state: 'whole'; records: object[]; text: string }
  | { state: 'damaged'; records: object[]; kept: boolean };

/** `ended`: whether a session in the backup has ended since that was written, which the backup cannot tell. */
export function readSessionsFile(file: string, ended: (record: object) => boolean = () => false): SessionsFileRead {
  const live = readCopy(file);
  if (live.state === 'whole') return { records: live.records, text: live.text, damaged: false, unkept: [] };
  const backupFile = `${file}.bak`;
  const backup = readCopy(backupFile);
  if (live.state === 'missing' && backup.state === 'missing') {
    return { records: [], damaged: false, unkept: [] };
  }

  const salvaged = live.state === 'missing' ? [] : live.records;
  const known = new Set(salvaged.flatMap(identitiesOf));
  const older = backup.state === 'missing' ? [] : backup.records;
  const missing = older.filter((record) => !identitiesOf(record).some((id) => known.has(id)) && !ended(record));
  logger.error(
    `${file} is ${live.state === 'missing' ? 'missing' : 'damaged'} — ${salvaged.length} session(s) read from it, ` +
      `${missing.length} more from its backup`,
  );
  const unkept = [
    live.state === 'damaged' && !live.kept && file,
    backup.state === 'damaged' && !backup.kept && backupFile,
  ];
  return { records: [...salvaged, ...missing], damaged: true, unkept: unkept.filter((f) => f !== false) };
}

function readCopy(file: string): Copy {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'damaged', records: [], kept: keepDamagedFile(file, undefined, error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not the parser's message: it quotes the text.
    return { state: 'damaged', records: salvageRecords(text), kept: keepDamagedFile(file, text, 'not valid JSON') };
  }
  if (!Array.isArray(parsed)) {
    return { state: 'damaged', records: [], kept: keepDamagedFile(file, text, 'not a list of sessions') };
  }
  const records = parsed.filter(isRecord);
  const strays = parsed.length - records.filter((record) => identitiesOf(record).length > 0).length;
  if (strays === 0) return { state: 'whole', records, text };
  const why = `${strays} of its records are not sessions`;
  return { state: 'damaged', records, kept: keepDamagedFile(file, text, why) };
}

const isRecord = (value: unknown): value is object =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** What a session is known by across a save: its thread, its task and its model session. */
function identitiesOf(record: object): string[] {
  const { key, taskId, sessionId } = record as Record<string, unknown>;
  return Object.entries({ key, taskId, sessionId })
    .filter(([, value]) => typeof value === 'string' && value !== '')
    .map(([name, value]) => `${name}\0${value}`);
}

/**
 * The whole records of a list that does not parse. A save writes one record a line (`jsonArrayPieces`); before that, and
 * after a rollback, the list is indented by two (`JSON.stringify(list, null, 2)`), where a record's braces are on lines
 * of their own at an indent of two and everything in it is deeper. A line break inside a string is escaped in both. So a
 * brace at an indent of two or less is a record's edge, also where a lost line break left it behind the edge before it.
 */
export function salvageRecords(text: string): object[] {
  const starts = [...text.matchAll(/(?:^|\n)(?: {0,2}|(?:\[| {0,2}\})[^\n]*?)\{/g)].map(
    (m) => m.index + m[0].length - 1,
  );
  return starts.flatMap((start, i) => {
    const part = text.slice(start, starts[i + 1]);
    const edge = /\n {0,2}\}/.exec(part);
    const upTo = (end: number) => recordIn(part.slice(0, end));
    const reads = [
      upTo(edge ? edge.index + edge[0].length : 0),
      recordsOnLine(part.split('\n', 1)[0]),
      upTo(part.lastIndexOf('}') + 1), // indented, and the line break before its last brace is lost
    ];
    return reads.find((read) => read.length > 0) ?? [];
  });
}

/** The record on a line that starts with one, and the next ones where the line break between them was lost. */
function recordsOnLine(line: string): object[] {
  // Where one may end: before what may be the next. It may also be in a list the record holds: then it does not parse yet.
  const ends = [...line.matchAll(/\}(?=(.{0,2}?)\{"key":)/g)].map((m) => [m.index + 1, m.index + 1 + m[1].length]);
  let start = 0;
  return [...ends, [line.lastIndexOf('}') + 1, line.length]].flatMap(([end, next]) => {
    const record = recordIn(line.slice(start, end));
    if (record.length > 0) start = next;
    return record;
  });
}

function recordIn(text: string): object[] {
  try {
    const record = JSON.parse(text);
    return 'key' in record ? [record] : []; // Its first field: without it, this is only a part of a record.
  } catch {
    return []; // Damaged inside: this record is only in the kept file.
  }
}

/**
 * Keep `file` as it is now under a name no save writes to. The name is the content's hash, so the same damage read on
 * every boot is kept once. A link, not a copy: a later save replaces the live name and leaves the kept file alone.
 * False when it could not be kept: it is then the only copy.
 */
export function keepDamagedFile(file: string, text: string | undefined, why: unknown): boolean {
  const id =
    text === undefined ? `unreadable-${Date.now()}` : createHash('sha256').update(text).digest('hex').slice(0, 16);
  const kept = `${file}.damaged-${id}`;
  const reason = why instanceof Error ? why.message : String(why);
  try {
    if (text === undefined) fs.renameSync(file, kept);
    else if (!holds(kept, text)) fs.linkSync(fs.realpathSync(file), kept);
    logger.error(`${file} cannot be used (${reason}) — kept as ${kept}`);
    return true;
  } catch (error) {
    if (
      text !== undefined &&
      replaceWith(kept, 0o600, (temp) => fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 }))
    ) {
      logger.error(`${file} cannot be used (${reason}) — copied to ${kept}`);
      return true;
    }
    logger.error(`${file} cannot be used (${reason}) and could not be kept beside itself`, error);
    return false;
  }
}

/** Whether `kept` is that copy already: something else may be under its name. */
function holds(kept: string, text: string): boolean {
  try {
    return fs.readFileSync(kept, 'utf-8') === text;
  } catch {
    return false;
  }
}

/** The files of `unkept` that still cannot be kept: tried again before each save, which must not write over them. */
export function stillUnkept(unkept: readonly string[]): string[] {
  return unkept.filter((file) => {
    let text: string | undefined;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; // moved away by a person
    }
    return !keepDamagedFile(file, text, 'damaged when it was read at the start');
  });
}

/**
 * `<file>.bak`: a copy of the live file, made at most once per interval — at once when what a restore must not lose
 * changed.
 *
 * `mustKeep` is that: what a restore from an older backup would get wrong at a cost, a lock gone or an ended session
 * alive again.
 */
export class SessionsFileBackup {
  private writtenAt: number | undefined;
  private written: string | undefined;
  private mustKeep = '';

  constructor(
    private readonly file: string,
    private readonly intervalMs: number = SESSIONS_BACKUP_INTERVAL_MS,
  ) {}

  /**
   * A save: `temp` becomes the live file, and then a copy of it the backup when that is due.
   *
   * Only a save that finds the backup in place and recent enough is not flushed, so a live file that a power loss tears
   * always has that backup to fall back on. The live file goes first: a save that fails leaves both files at the last
   * one that did not.
   */
  save(temp: string, mode: number, mustKeep: string): void {
    const now = Date.now();
    if (!this.isDue(mustKeep, now)) {
      fs.renameSync(temp, this.file);
      return;
    }
    replaceFlushed(temp, this.file);
    this.copy(mode, mustKeep, now);
  }

  /**
   * For a live file that was read and is whole. The save that wrote it may not have flushed it, and its backup may turn
   * out not to be writable: so it is flushed first.
   */
  renew(mode: number, mustKeep: string, now: number = Date.now()): void {
    if (!this.isDue(mustKeep, now)) return;
    try {
      flush(this.file);
      fsyncDir(path.dirname(this.file));
    } catch (error) {
      logger.error(`Could not flush ${this.file}`, error);
    }
    this.copy(mode, mustKeep, now);
  }

  /** The flushed live file becomes the backup. One that could not be written stays due. */
  private copy(mode: number, mustKeep: string, now: number): void {
    const copied = replaceWith(this.backup, mode, (temp) => {
      fs.closeSync(fs.openSync(temp, 'wx', 0o600)); // nobody else reads it while it is written
      // A copy the system makes, not a link: an edit of the live file must not reach the backup.
      fs.copyFileSync(this.file, temp);
    });
    if (!copied) return;
    this.writtenAt = now;
    this.written = identityOf(this.backup);
    this.mustKeep = mustKeep;
  }

  private get backup(): string {
    return `${this.file}.bak`;
  }

  private isDue(mustKeep: string, now: number): boolean {
    if (this.writtenAt === undefined || mustKeep !== this.mustKeep) return true;
    if (this.written === undefined || identityOf(this.backup) !== this.written) return true; // removed or replaced since
    const age = now - this.writtenAt;
    return age < 0 || age >= this.intervalMs;
  }
}

/** Which file, with which content, is at `file`; undefined for none. */
function identityOf(file: string): string | undefined {
  try {
    const { ino, size, mtimeMs } = fs.statSync(file);
    return `${ino}:${size}:${mtimeMs}`;
  } catch {
    return undefined;
  }
}

function flush(file: string): void {
  const fd = fs.openSync(file, 'r'); // the file's mode may be read-only
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Rename `temp` over `target`, the text flushed before it and the rename after it: no power loss tears `target`. */
function replaceFlushed(temp: string, target: string): void {
  flush(temp);
  fs.renameSync(temp, target);
  fsyncDir(path.dirname(target));
}

/** `write` fills a temp file, then {@link replaceFlushed}. The `.tmp` name is one the registry's orphan sweep removes. */
function replaceWith(target: string, mode: number, write: (temp: string) => void): boolean {
  const temp = path.join(path.dirname(target), `${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    write(temp);
    fs.chmodSync(temp, mode);
    replaceFlushed(temp, target);
    return true;
  } catch (error) {
    fs.rmSync(temp, { force: true });
    logger.error(`Could not write ${target}`, error);
    return false;
  }
}
