import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FollowupReadRecordStore } from '../followup-read-record-store';

/**
 * 06 §6.12 — the read record must outlive a restart (review R3 of the steering fix): a read row whose turn died on
 * a 429 is `resolved` on disk, and only this record says it goes back in line if the retry drops the session.
 */
describe('FollowupReadRecordStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-record-'));
    file = path.join(dir, 'followup-read-unconfirmed.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('loads an empty record when nothing was written yet', () => {
    expect(new FollowupReadRecordStore({ path: file }).load()).toEqual([]);
  });

  it('round-trips the rows a restarted host needs', () => {
    const rows = [
      { uuid: 'u1', sessionKey: 'C1:1.0', queueKey: 'C1:1.0', turnEpoch: 3 },
      { uuid: 'u2', sessionKey: 'C1:1.0', queueKey: 'C1:0.5', pendingReopen: true as const },
    ];
    new FollowupReadRecordStore({ path: file }).save(rows);

    expect(new FollowupReadRecordStore({ path: file }).load()).toEqual(rows);
  });

  it('falls back to the last good generation when the live file is broken', () => {
    const store = new FollowupReadRecordStore({ path: file });
    store.save([{ uuid: 'u1', sessionKey: 'k', queueKey: 'k' }]);
    store.save([
      { uuid: 'u1', sessionKey: 'k', queueKey: 'k' },
      { uuid: 'u2', sessionKey: 'k', queueKey: 'k' },
    ]);
    fs.writeFileSync(file, '{ not json');

    expect(store.load()).toEqual([{ uuid: 'u1', sessionKey: 'k', queueKey: 'k' }]);
  });

  it('refuses to report an empty record when nothing it holds is usable', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, rows: [{ uuid: 7 }] }));

    expect(() => new FollowupReadRecordStore({ path: file }).load()).toThrow();
  });
});
