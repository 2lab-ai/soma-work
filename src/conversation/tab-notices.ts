/**
 * What waits to be seen behind the tabs of a session's card (.prd/49 §6, #1723): errors in its work log, and a read of
 * its code changes that failed — until the person looks. One small file per conversation that ever had something to see,
 * `DATA_DIR/tab-notices/<conversationId>.json`: what there is, and how far each person has seen it. Errors are noted as
 * they are logged, so nothing here reads the work log, and what was logged before this existed is nobody's news.
 */

import path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { isStoreKey } from '../code-changes/store';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';

const logger = new Logger('TabNotices');

export type NoticeTab = 'log' | 'changes';

/** The reader's name in the marks for whoever comes with the shared viewer token. */
export const TOKEN_READER = '@token';

export interface TabNotice {
  /** How many this person has not seen. */
  count: number;
  /** What to mark as seen for that: the newest there is. */
  upTo: number;
}

interface Doc {
  version: 1;
  /** The seqs of the work log's error entries, oldest first: the newest {@link MAX_ERRORS}. */
  errors: number[];
  /** When the last read of the code changes ended, if it failed (epoch ms). */
  changesFailedAt?: number;
  /** Per person: the newest error, and the last failed read, they have seen. */
  seen: Record<string, Partial<Record<NoticeTab, number>>>;
}

const MAX_ERRORS = 200;
const MAX_CACHED = 500;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPlain = (v: unknown): v is object => !!v && typeof v === 'object' && !Array.isArray(v);

function validate(raw: unknown): Doc {
  const d = raw as Doc;
  const isMarks = (m: unknown) => isPlain(m) && Object.values(m).every(isNum);
  if (
    d?.version !== 1 ||
    !Array.isArray(d.errors) ||
    !d.errors.every(isNum) ||
    !(d.changesFailedAt === undefined || isNum(d.changesFailedAt)) ||
    !isPlain(d.seen) ||
    !Object.values(d.seen).every(isMarks)
  ) {
    throw new Error('not a tab-notices document');
  }
  return d;
}

export class TabNoticeStore {
  private readonly docs = new Map<string, Doc>();

  constructor(
    readonly baseDir: string = path.join(DATA_DIR, 'tab-notices'),
    /** Something changed: for everyone who follows the conversation, or (`reader`) for that person alone. */
    private readonly onMoved: (conversationId: string, reader?: string) => void = () => {},
  ) {}

  /** The work log took an entry: only what went wrong waits to be seen. */
  logged(conversationId: string, entry: { kind: string; seq: number }): void {
    if (entry.kind === 'error') this.errorLogged(conversationId, entry.seq);
  }

  errorLogged(conversationId: string, seq: number): void {
    this.change(conversationId, (doc) => {
      doc.errors = [...doc.errors, seq].slice(-MAX_ERRORS);
    });
  }

  /** A read of the code changes ended: at `failedAt` without everything, or (undefined) with it — then none waits. */
  changesRead(conversationId: string, failedAt: number | undefined): void {
    if (failedAt === undefined && this.doc(conversationId)?.changesFailedAt === undefined) return;
    this.change(conversationId, (doc) => {
      if (failedAt === undefined) delete doc.changesFailedAt;
      else {
        // Past whatever anyone has seen, whatever the clock says: each failed read is a new one.
        const seen = Object.values(doc.seen).map((marks) => marks.changes ?? 0);
        doc.changesFailedAt = Math.max(failedAt, ...seen.map((at) => at + 1));
      }
    });
  }

  /** What `reader` has not seen of it. */
  of(conversationId: string, reader: string): Record<NoticeTab, TabNotice> {
    const doc = this.doc(conversationId);
    const seen = doc?.seen[reader];
    const errors = doc?.errors ?? [];
    const failedAt = doc?.changesFailedAt ?? 0;
    return {
      log: { count: errors.filter((seq) => seq > (seen?.log ?? 0)).length, upTo: errors[errors.length - 1] ?? 0 },
      changes: { count: failedAt > (seen?.changes ?? 0) ? 1 : 0, upTo: failedAt },
    };
  }

  /** `reader` looked at a tab that held everything up to `upTo`. */
  see(conversationId: string, reader: string, tab: NoticeTab, upTo: number): void {
    const now = this.of(conversationId, reader)[tab];
    // Nothing new to see, or a mark for something there is not (yet): not taken.
    if (now.count === 0 || upTo > now.upTo) return;
    if (upTo <= (this.doc(conversationId)?.seen[reader]?.[tab] ?? 0)) return;
    this.change(
      conversationId,
      (doc) => {
        doc.seen[reader] = { ...doc.seen[reader], [tab]: upTo };
      },
      reader,
    );
  }

  private change(conversationId: string, edit: (doc: Doc) => void, reader?: string): void {
    if (!isStoreKey(conversationId)) return;
    const doc: Doc = this.doc(conversationId) ?? { version: 1, errors: [], seen: Object.create(null) };
    edit(doc);
    this.keep(conversationId, doc);
    try {
      atomicWriteJson(this.file(conversationId), doc);
    } catch (error) {
      // It holds in memory until the next change is saved: a count that comes back after a restart is the worst of it.
      logger.warn('tab notices not saved', { conversationId, error: (error as Error).message });
    }
    this.onMoved(conversationId, reader);
  }

  private doc(conversationId: string): Doc | undefined {
    if (!isStoreKey(conversationId)) return undefined;
    const held = this.docs.get(conversationId);
    if (held) return held;
    try {
      const doc = readJsonWithBackup(this.file(conversationId), validate);
      if (doc) this.keep(conversationId, doc);
      return doc;
    } catch (error) {
      logger.warn('tab notices unreadable — starting over', { conversationId, error: (error as Error).message });
      return undefined;
    }
  }

  private keep(conversationId: string, doc: Doc): void {
    this.docs.delete(conversationId);
    this.docs.set(conversationId, doc);
    for (const old of this.docs.keys()) {
      if (this.docs.size <= MAX_CACHED) break;
      this.docs.delete(old);
    }
  }

  private file(conversationId: string): string {
    return path.join(this.baseDir, `${conversationId}.json`);
  }
}

let store: TabNoticeStore | undefined;
let moved: ((conversationId: string, reader?: string) => void) | undefined;

export function getTabNotices(): TabNoticeStore {
  store ??= new TabNoticeStore(undefined, (conversationId, reader) => moved?.(conversationId, reader));
  return store;
}

/** Who tells the open dashboards (index.ts). */
export function setOnTabNoticesMoved(fn: ((conversationId: string, reader?: string) => void) | undefined): void {
  moved = fn;
}
