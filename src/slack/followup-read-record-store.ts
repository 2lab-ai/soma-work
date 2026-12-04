import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { DATA_DIR } from '@soma/common/env-paths';

/**
 * The durable half of the host's read record (`.prd/06` §6.12): a steered message the model read stays
 * `resolved (consumed)` in the follow-up queue, and until a healthy model turn confirms it, one row here
 * says which queue row to put back in line if an executor error path drops the SDK session.
 *
 * It has to outlive a restart: a turn that read the message and died on a pool 429 leaves the row
 * resolved, the host restarts during the hour-long backoff, and the retry that resumes the session may
 * be the one that cannot (`No conversation found`) — the record is then the only way back to the
 * message. Temp files are not kept here: they are per-process and a restart does not keep them either.
 *
 * Path `<DATA_DIR>/followup-read-unconfirmed.json`, written through `@soma/common/atomic-json`
 * (`rules/config.md` §절대규칙 2–4: one path owner, temp+rename, `.bak` fallback, no silent empty load).
 */

/** File name under `DATA_DIR`. */
export const FOLLOWUP_READ_RECORD_FILENAME = 'followup-read-unconfirmed.json';

const STORE_VERSION = 1;

export interface FollowupReadRecordRow {
  /** The steer uuid the row was pushed under — the key `reopenConsumed` addresses. */
  uuid: string;
  /** The session key the executor ran under (its hooks report this key). */
  sessionKey: string;
  /** The queue bucket the row lives in. */
  queueKey: string;
  /** The run generation the message was pushed into. */
  turnEpoch?: number;
  /** A reopen was attempted and its write failed: retried, never confirmed away. */
  pendingReopen?: true;
  /** The reading run said the message did not run: only a run after this generation confirms it. */
  confirmAfter?: number;
  /** The SDK session (transcript) the read went into. */
  sdkSessionId?: string;
  /**
   * The steer's attachment copies the record holds until the read is confirmed or reopened. Uploads live under
   * `DATA_DIR` and outlive the process, so a restarted host still has to release them. Kept as the file handler
   * wrote them (`path` is what the release needs).
   */
  files?: Array<Record<string, unknown> & { path: string }>;
}

/** Structural port so tests hand in an in-memory double. */
export interface FollowupReadRecordStorePort {
  load(): FollowupReadRecordRow[];
  save(rows: FollowupReadRecordRow[]): void;
}

function isRow(value: unknown): value is FollowupReadRecordRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.uuid === 'string' &&
    row.uuid.length > 0 &&
    typeof row.sessionKey === 'string' &&
    typeof row.queueKey === 'string' &&
    (row.turnEpoch === undefined || (typeof row.turnEpoch === 'number' && Number.isSafeInteger(row.turnEpoch))) &&
    (row.pendingReopen === undefined || row.pendingReopen === true) &&
    (row.confirmAfter === undefined ||
      (typeof row.confirmAfter === 'number' && Number.isSafeInteger(row.confirmAfter))) &&
    (row.sdkSessionId === undefined || typeof row.sdkSessionId === 'string') &&
    (row.files === undefined ||
      (Array.isArray(row.files) &&
        row.files.every(
          (file) => !!file && typeof file === 'object' && typeof (file as { path?: unknown }).path === 'string',
        )))
  );
}

function validate(raw: unknown): FollowupReadRecordRow[] {
  const doc = raw as { version?: unknown; rows?: unknown } | null;
  if (!doc || typeof doc !== 'object' || doc.version !== STORE_VERSION || !Array.isArray(doc.rows)) {
    throw new Error('not a follow-up read record (version 1 with rows[])');
  }
  if (!doc.rows.every(isRow)) throw new Error('a row is malformed');
  return doc.rows.map((row) => ({ ...row }));
}

export class FollowupReadRecordStore implements FollowupReadRecordStorePort {
  private readonly path: string;

  constructor(options: { path?: string } = {}) {
    this.path = options.path ?? path.join(DATA_DIR, FOLLOWUP_READ_RECORD_FILENAME);
  }

  /** Empty when there is no file yet; throws when both the file and its `.bak` are unusable. */
  load(): FollowupReadRecordRow[] {
    return readJsonWithBackup(this.path, validate) ?? [];
  }

  save(rows: FollowupReadRecordRow[]): void {
    atomicWriteJson(this.path, { version: STORE_VERSION, rows }, { validatePrevious: (prev) => isDoc(prev) });
  }
}

function isDoc(prev: unknown): boolean {
  try {
    validate(prev);
    return true;
  } catch {
    return false;
  }
}
