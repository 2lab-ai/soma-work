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
  /** The last read of the code changes that failed (`at`, its number: epoch ms, always past the one before), still so? */
  changes?: { at: number; failed: boolean };
  /** Per person: the newest error, and the last failed read, they have seen. */
  seen: Record<string, Partial<Record<NoticeTab, number>>>;
}

const MAX_ERRORS = 200;
const MAX_CACHED = 500;

/** A number a look can name (the route takes no other). */
const isNum = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isPlain = (v: unknown): v is object => !!v && typeof v === 'object' && !Array.isArray(v);

function validate(raw: unknown): Doc {
  const d = raw as Doc;
  const isMarks = (m: unknown) => isPlain(m) && Object.values(m).every(isNum);
  if (
    d?.version !== 1 ||
    !Array.isArray(d.errors) ||
    !d.errors.every(isNum) ||
    !(
      d.changes === undefined ||
      (isPlain(d.changes) && isNum(d.changes.at) && typeof d.changes.failed === 'boolean')
    ) ||
    !isPlain(d.seen) ||
    !Object.values(d.seen).every(isMarks)
  ) {
    throw new Error('not a tab-notices document');
  }
  return d;
}

export type NoticesMoved = (conversationId: string, tab: NoticeTab, reader?: string) => void;

export class TabNoticeStore {
  private readonly docs = new Map<string, Doc>();

  constructor(
    readonly baseDir: string = path.join(DATA_DIR, 'tab-notices'),
    /** What waits behind `tab` changed: for everyone who may see it, or (`reader`) for that person alone. */
    private readonly onMoved: NoticesMoved = () => {},
  ) {}

  /** The work log took an entry: only what went wrong waits to be seen. */
  logged(conversationId: string, entry: { kind: string; seq: number }): void {
    if (entry.kind === 'error') this.errorLogged(conversationId, entry.seq);
  }

  errorLogged(conversationId: string, seq: number): void {
    this.change(conversationId, 'log', (doc) => {
      doc.errors = [...doc.errors, seq].slice(-MAX_ERRORS);
    });
  }

  /** A read of the code changes ended: at `failedAt` without everything, or (undefined) with it — then none waits. */
  changesRead(conversationId: string, failedAt: number | undefined): void {
    const last = this.doc(conversationId)?.changes;
    if (failedAt === undefined && !last?.failed) return;
    this.change(conversationId, 'changes', (doc) => {
      // Past the one before, whatever the clock says and whoever saw it: a look at that one is no look at this.
      doc.changes =
        failedAt === undefined
          ? { at: last?.at ?? 0, failed: false }
          : { at: Math.max(failedAt, (last?.at ?? 0) + 1), failed: true };
    });
  }

  /** What `reader` has not seen of it. */
  of(conversationId: string, reader: string): Record<NoticeTab, TabNotice> {
    const doc = this.doc(conversationId);
    const seen = doc?.seen[reader];
    const errors = doc?.errors ?? [];
    const failedAt = doc?.changes?.failed ? doc.changes.at : 0;
    return {
      log: { count: errors.filter((seq) => seq > (seen?.log ?? 0)).length, upTo: errors[errors.length - 1] ?? 0 },
      changes: { count: failedAt > (seen?.changes ?? 0) ? 1 : 0, upTo: failedAt },
    };
  }

  /** `reader` looked at a tab that held everything up to `upTo`. Throws when that cannot be kept: it still waits. */
  see(conversationId: string, reader: string, tab: NoticeTab, upTo: number): void {
    const now = this.of(conversationId, reader)[tab];
    // A mark for something there is not (yet), or one that leaves as much to see as there was: not taken.
    const errors = this.doc(conversationId)?.errors ?? [];
    const left = tab === 'log' ? errors.filter((seq) => seq > upTo).length : upTo < now.upTo ? 1 : 0;
    if (upTo > now.upTo || left >= now.count) return;
    this.change(
      conversationId,
      tab,
      (doc) => {
        doc.seen[reader] = { ...doc.seen[reader], [tab]: upTo };
      },
      reader,
    );
  }

  private change(conversationId: string, tab: NoticeTab, edit: (doc: Doc) => void, reader?: string): void {
    if (!isStoreKey(conversationId)) return;
    const doc: Doc = structuredClone(this.doc(conversationId)) ?? { version: 1, errors: [], seen: {} };
    edit(doc);
    try {
      atomicWriteJson(this.file(conversationId), doc);
    } catch (error) {
      // A look is not taken, and its person is told. News is, in memory, until the next change is saved: a full disk
      // hides no error.
      if (reader !== undefined) throw error;
      logger.warn('tab notices not saved', { conversationId, error: (error as Error).message });
    }
    this.keep(conversationId, doc);
    this.onMoved(conversationId, tab, reader);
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
let moved: NoticesMoved | undefined;

export function getTabNotices(): TabNoticeStore {
  store ??= new TabNoticeStore(undefined, (...what) => moved?.(...what));
  return store;
}

/** Who tells the open dashboards (index.ts). */
export function setOnTabNoticesMoved(fn: NoticesMoved | undefined): void {
  moved = fn;
}
