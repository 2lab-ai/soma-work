/**
 * Where a conversation's code changes live: `DATA_DIR/code-changes/<conversationId>.json`, one document, written whole
 * with `atomicWriteJson` (+ `.bak`, rules/config.md). The dashboard and the sweeper read it; only the collector writes.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { isSafePathSegment } from '@soma/common/path-utils';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { listView } from './list-view';
import type { CodeChangesDoc } from './types';

const logger = new Logger('CodeChangesStore');

/** A conversation id usable as a file name. */
export function isStoreKey(conversationId: unknown): conversationId is string {
  return (
    typeof conversationId === 'string' &&
    conversationId.length > 0 &&
    conversationId.length <= 128 &&
    /^[\w.-]+$/.test(conversationId) &&
    isSafePathSegment(conversationId)
  );
}

/** The commit shas (and, apart, the merged PR ids) one document remembers as counted — the newest. */
export const MAX_COUNTED_COMMITS = 2000;
/** The lists kept in memory (`readList`) — the conversations read last. */
const MAX_LISTS = 50;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const optStr = (v: unknown) => v === undefined || typeof v === 'string';
/** Every field a reader uses without a check of its own: a path, the counts, the status, a patch (sized by bytes). */
const fileOk = (f: unknown) =>
  isObj(f) &&
  typeof f.path === 'string' &&
  typeof f.status === 'string' &&
  isNum(f.additions) &&
  isNum(f.deletions) &&
  optStr(f.patch) &&
  optStr(f.oldPath);
const filesOk = (v: unknown) => Array.isArray(v) && v.every(fileOk);
const layerOk = (v: unknown) => isObj(v) && filesOk(v.files) && isNum(v.additions) && isNum(v.deletions);

/** The shape every reader relies on — a damaged live file falls back to `.bak` instead of breaking reads and collects. */
function validate(raw: unknown): CodeChangesDoc {
  const d = raw as CodeChangesDoc;
  if (
    !isObj(d) ||
    d.version !== 1 ||
    !Array.isArray(d.checkouts) ||
    !Array.isArray(d.prs) ||
    !d.checkouts.every(
      (c) =>
        isObj(c) &&
        typeof c.id === 'string' &&
        typeof c.repo === 'string' &&
        typeof c.dir === 'string' &&
        layerOk(c.uncommitted) &&
        layerOk(c.committed) &&
        Array.isArray(c.committed.commits),
    ) ||
    !d.prs.every(
      (p) =>
        isObj(p) &&
        typeof p.id === 'string' &&
        typeof p.url === 'string' &&
        typeof p.repo === 'string' &&
        typeof p.state === 'string' &&
        isNum(p.number) &&
        isNum(p.additions) &&
        isNum(p.deletions) &&
        optStr(p.headSha) &&
        filesOk(p.files),
    )
  ) {
    throw new Error('not a code-changes document');
  }
  if (!isObj(d.counted) || !Array.isArray(d.counted.commits)) d.counted = { commits: [] };
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string') : []);
  d.counted = {
    commits: strings(d.counted.commits),
    ...(d.counted.merges !== undefined ? { merges: strings(d.counted.merges) } : {}),
  };
  return d;
}

export class CodeChangesStore {
  constructor(readonly baseDir: string = path.join(DATA_DIR, 'code-changes')) {}

  private file(conversationId: string): string {
    return path.join(this.baseDir, `${conversationId}.json`);
  }

  read(conversationId: string): CodeChangesDoc | undefined {
    if (!isStoreKey(conversationId)) return undefined;
    try {
      return readJsonWithBackup(this.file(conversationId), validate);
    } catch (error) {
      logger.warn('code-changes document unreadable', { conversationId, error: (error as Error).message });
      return undefined;
    }
  }

  /**
   * The document without its patches (`listView`), for an answer that must not wait: a document may hold 6 MiB of
   * them, parsed once per write of the file — not at all when this store wrote it. Shared between callers — not to be
   * changed.
   */
  readList(conversationId: string): CodeChangesDoc | undefined {
    if (!isStoreKey(conversationId)) return undefined;
    const of = this.generation(conversationId);
    const had = this.lists.get(conversationId);
    if (of && had?.of === of) return had.list;
    const doc = this.read(conversationId);
    // No live file: its `.bak` answered, and the next write of the file must be seen.
    return doc ? this.remember(conversationId, of, doc) : undefined;
  }

  /** Keeps the list of the document as written in `of` (nothing for no file), and gives it. */
  private remember(conversationId: string, of: string | undefined, doc: CodeChangesDoc): CodeChangesDoc {
    const list = listView(doc);
    this.lists.delete(conversationId);
    if (!of) return list;
    this.lists.set(conversationId, { of, list });
    for (const old of this.lists.keys()) {
      if (this.lists.size <= MAX_LISTS) break;
      this.lists.delete(old);
    }
    return list;
  }

  /** Which write of the document is on disk: each one is a new file (temp + rename). */
  private generation(conversationId: string): string | undefined {
    try {
      const s = fs.statSync(this.file(conversationId));
      return `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch {
      return undefined;
    }
  }

  private readonly lists = new Map<string, { of: string; list: CodeChangesDoc }>();

  write(doc: CodeChangesDoc): void {
    if (!isStoreKey(doc.conversationId)) return;
    atomicWriteJson(this.file(doc.conversationId), doc);
    this.remember(doc.conversationId, this.generation(doc.conversationId), doc);
  }

  /** The metrics took these commits and merges: later collects do not hand them on again. Each list keeps its newest. */
  markCounted(conversationId: string, done: { commits?: string[]; merges?: string[] }): void {
    const commits = done.commits ?? [];
    const merges = done.merges ?? [];
    if (commits.length === 0 && merges.length === 0) return;
    const doc = this.read(conversationId);
    if (!doc) return;
    const add = (have: string[] | undefined, more: string[]) =>
      [...new Set([...(have ?? []), ...more])].slice(-MAX_COUNTED_COMMITS);
    doc.counted = { commits: add(doc.counted.commits, commits), merges: add(doc.counted.merges, merges) };
    this.write(doc);
  }

  /**
   * When this host started counting commits from the collector (epoch ms), fixed at the first call and kept on disk.
   * Commits made before it were the old command-output parser's to count (.prd/26 §5): they are not counted again.
   */
  countingSince(now: () => number = Date.now): number {
    const file = path.join(this.baseDir, '.counting-since.json');
    try {
      const v = readJsonWithBackup(file, (raw) => {
        if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error('not a time');
        return raw;
      });
      if (v !== undefined) return v;
    } catch (error) {
      logger.warn('code-changes counting start unreadable — starting now', { error: (error as Error).message });
    }
    // Fixed at the first attempt for this process, and saved again on each call until it is on disk: a restart after a
    // failed save would otherwise pick a later start and skip the commits in between for good (#1301 review).
    this.pendingStart ??= now();
    try {
      atomicWriteJson(file, this.pendingStart);
    } catch (error) {
      logger.warn('code-changes counting start not saved — will try again', { error: (error as Error).message });
    }
    return this.pendingStart;
  }

  private pendingStart: number | undefined;
}

let _store: CodeChangesStore | undefined;
export function getCodeChangesStore(): CodeChangesStore {
  if (!_store) _store = new CodeChangesStore();
  return _store;
}
