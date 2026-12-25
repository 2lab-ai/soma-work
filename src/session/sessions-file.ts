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
 * per interval, from the text that is about to be saved, and it is the copy that is flushed to disk.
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

export function readSessionsFile(file: string): SessionsFileRead {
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
  const missing = older.filter((record) => !identitiesOf(record).some((id) => known.has(id)));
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
  if (records.length === parsed.length) return { state: 'whole', records, text };
  const why = `${parsed.length - records.length} of its records are not sessions`;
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
 * The whole records of a list that does not parse. `JSON.stringify(list, null, 2)` puts a record's braces alone on
 * their lines at an indent of two, and a line break inside a string is escaped, so those lines are the records' edges.
 */
export function salvageRecords(text: string): object[] {
  const records: object[] = [];
  let start = -1;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line === '  {') {
      start = index;
    } else if (start >= 0 && (line === '  }' || line === '  },')) {
      try {
        records.push(JSON.parse(`${lines.slice(start, index).join('\n')}\n}`));
      } catch {
        // Damaged inside: this record is only in the kept file.
      }
      start = -1;
    }
  }
  return records;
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
    else if (!holds(kept, text)) fs.linkSync(file, kept);
    logger.error(`${file} cannot be used (${reason}) — kept as ${kept}`);
    return true;
  } catch (error) {
    if (text !== undefined && writeText(kept, text, 0o600)) {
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

/** `<file>.bak`: the saved text, written at most once per interval — at once when what a restore must not lose changed. */
export class SessionsFileBackup {
  private writtenAt: number | undefined;
  private mustKeep = '';

  constructor(
    private readonly file: string,
    private readonly intervalMs: number = SESSIONS_BACKUP_INTERVAL_MS,
  ) {}

  /**
   * `text` is the live file, or is about to be: the backup goes first, so that a live file torn by a power loss never
   * stands beside an older one. `mustKeep` is what a restore from an older backup would get wrong at a cost: a lock
   * gone, an ended session alive again.
   *
   * True when it was due: the live file has to be flushed too. Written, an older live file must not outlive a power
   * loss beside it: a whole one is read without a look at the backup. Not written (the next call tries again), the
   * live file is the only copy.
   */
  renew(text: string, mode: number, mustKeep: string, now: number = Date.now()): boolean {
    const age = this.writtenAt === undefined ? Number.POSITIVE_INFINITY : now - this.writtenAt;
    if (age >= 0 && age < this.intervalMs && mustKeep === this.mustKeep) return false;
    if (writeText(`${this.file}.bak`, text, mode)) {
      this.writtenAt = now;
      this.mustKeep = mustKeep;
    }
    return true;
  }

  /** The save it was renewed for failed after it: due at the next one, which is flushed again. */
  saveFailed(): void {
    this.writtenAt = undefined;
  }
}

/** Rename `temp` over `target`, the text flushed before it and the rename after it: no power loss tears `target`. */
export function replaceFlushed(temp: string, target: string): void {
  const fd = fs.openSync(temp, 'r'); // the file's mode may be read-only
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  fsyncDir(path.dirname(target));
}

/** Temp file, then {@link replaceFlushed}. The `.tmp` name is one the registry's orphan sweep removes. */
function writeText(target: string, text: string, mode: number): boolean {
  const temp = path.join(path.dirname(target), `${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temp, 'wx', mode);
    try {
      fs.writeFileSync(fd, text);
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
    replaceFlushed(temp, target);
    return true;
  } catch (error) {
    fs.rmSync(temp, { force: true });
    logger.error(`Could not write ${target}`, error);
    return false;
  }
}
