/**
 * Reading a damaged sessions.json: nothing on disk is lost, and "unreadable" is never "empty".
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fsyncDir } from '@soma/common/atomic-write';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSessionsFile, SessionsFileBackup, salvageRecords } from '../sessions-file';

vi.mock('@soma/common/atomic-write', () => ({ fsyncDir: vi.fn() }));

const rec = (i: number, extra: Record<string, unknown> = {}) => ({
  key: `C1:${i}.1`,
  channelId: 'C1',
  threadTs: `${i}.1`,
  taskId: `t${i}`,
  sessionId: `s${i}`,
  // Text that looks like the edge of a record: inside a string a line break is escaped, and U+2028 is not one.
  title: `title ${i}\n  },\n  {\u2028  {`,
  halt: { atMs: i, tools: [{ name: 'a' }, {}] },
  ...extra,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => rec(i));
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const parses = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

let dir: string;
let file: string;
const keysOf = (records: unknown[]) => records.map((r) => (r as { key: string }).key);
const kept = () => fs.readdirSync(dir).filter((name) => name.includes('.damaged-'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-file-'));
  file = path.join(dir, 'sessions.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('salvageRecords', () => {
  it('returns every whole record before the cut', () => {
    const text = pretty(many(5));
    expect(keysOf(salvageRecords(text.slice(0, -20)))).toEqual(['C1:0.1', 'C1:1.1', 'C1:2.1', 'C1:3.1']);
  });

  it('returns nothing from text that is not a list of records', () => {
    expect(salvageRecords('')).toEqual([]);
    expect(salvageRecords('\0\0\0\0')).toEqual([]);
    expect(salvageRecords(pretty({ a: { b: 1 } }))).toEqual([]);
  });

  it('returns the whole records after a damaged start', () => {
    const text = pretty(many(4));
    const cut = text.indexOf('"key": "C1:1.1"');
    expect(keysOf(salvageRecords('\0'.repeat(cut) + text.slice(cut)))).toEqual(['C1:2.1', 'C1:3.1']);
  });

  it('leaves out a record damaged in the middle and keeps the ones after it', () => {
    const text = pretty(many(4)).replace('"taskId": "t1"', '"taskId": "t1');
    expect(keysOf(salvageRecords(text))).toEqual(['C1:0.1', 'C1:2.1', 'C1:3.1']);
  });

  it.each([
    ['lost', ''],
    ['a #', '#'],
    ['a line break', '\n'],
    ['a quote', '"'],
    ['an opening brace', '{'],
    ['a closing brace', '}'],
  ])('any one character %s costs one record at most, and changes none', (_, instead) => {
    const text = pretty(many(3));
    const whole = many(3).map(pretty);
    for (let at = 0; at < text.length; at++) {
      const damaged = text.slice(0, at) + instead + text.slice(at + 1);
      if (parses(damaged)) continue;
      const read = salvageRecords(damaged).map(pretty);
      expect(whole, `character ${at}`).toEqual(expect.arrayContaining(read));
      expect(new Set(read).size, `character ${at}`).toBeGreaterThanOrEqual(2);
    }
  });

  it('a line break or a space of the indent lost costs no record, even when the file is cut too', () => {
    const text = pretty(many(4)).slice(0, -20);
    for (const { index } of text.matchAll(/\n/g)) {
      for (const at of text[index + 1] === ' ' ? [index, index + 1] : [index]) {
        const read = salvageRecords(text.slice(0, at) + text.slice(at + 1));
        expect(keysOf(read), `character ${at}`).toEqual(['C1:0.1', 'C1:1.1', 'C1:2.1']);
      }
    }
  });

  it('a line break between two records, or before the first, that became something else costs none', () => {
    const text = pretty(many(3));
    for (const [edge, broken] of [
      ['\n  },\n  {', '\n  },#  {'],
      ['\n  },\n  {', '\n  },{'],
      ['[\n  {', '[#  {'],
      ['[\n  {', '[{'],
    ]) {
      expect(keysOf(salvageRecords(text.replace(edge, broken))), broken).toEqual(['C1:0.1', 'C1:1.1', 'C1:2.1']);
    }
  });
});

describe('readSessionsFile', () => {
  it('no file and no backup is a new store', () => {
    expect(readSessionsFile(file)).toEqual({ records: [], damaged: false, unkept: [] });
  });

  it('a whole file is read as it is, and keeps no copy', () => {
    fs.writeFileSync(file, pretty(many(3)));
    const read = readSessionsFile(file);
    expect(read).toMatchObject({ damaged: false });
    expect(keysOf(read.records)).toEqual(['C1:0.1', 'C1:1.1', 'C1:2.1']);
    expect(kept()).toEqual([]);
  });

  it('an empty list is a whole file: the backup does not bring ended sessions back', () => {
    fs.writeFileSync(file, '[]');
    fs.writeFileSync(`${file}.bak`, pretty(many(3)));
    expect(readSessionsFile(file)).toMatchObject({ records: [], damaged: false });
  });

  it('a cut file: its whole records, and from the backup only the sessions it no longer names', () => {
    fs.writeFileSync(`${file}.bak`, pretty([rec(1, { title: 'old' }), rec(3), rec(9)]));
    fs.writeFileSync(file, pretty(many(4)).slice(0, -20));
    const read = readSessionsFile(file);
    expect(read.damaged).toBe(true);
    expect(keysOf(read.records)).toEqual(['C1:0.1', 'C1:1.1', 'C1:2.1', 'C1:3.1', 'C1:9.1']);
    expect((read.records[1] as { title: string }).title).toBe(rec(1).title);
  });

  it('a backup record of a session that moved to another thread since is not a second session', () => {
    fs.writeFileSync(`${file}.bak`, pretty([rec(1, { key: 'C1:old', threadTs: 'old' })]));
    fs.writeFileSync(file, `${pretty(many(2)).slice(0, -2)},`);
    expect(keysOf(readSessionsFile(file).records)).toEqual(['C1:0.1', 'C1:1.1']);
  });

  it.each([
    ['empty', ''],
    ['zeroed', '\0'.repeat(64)],
    ['not a list', '{"a":1}'],
  ])('a file that is %s falls back to the backup and is kept beside it', (_name, text) => {
    fs.writeFileSync(`${file}.bak`, pretty(many(2)));
    fs.writeFileSync(file, text);
    const read = readSessionsFile(file);
    expect(read.damaged).toBe(true);
    expect(keysOf(read.records)).toEqual(['C1:0.1', 'C1:1.1']);
    expect(kept()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, kept()[0]), 'utf-8')).toBe(text);
  });

  it('a list with something that is no record in it is damaged: the backup has what that was', () => {
    fs.writeFileSync(`${file}.bak`, pretty(many(3)));
    fs.writeFileSync(file, pretty([rec(0), null, 7, [], rec(2)]));
    const read = readSessionsFile(file);
    expect(read.damaged).toBe(true);
    expect(keysOf(read.records)).toEqual(['C1:0.1', 'C1:2.1', 'C1:1.1']);
    expect(kept()).toHaveLength(1);
  });

  it('so is one whose record names no session', () => {
    fs.writeFileSync(`${file}.bak`, pretty(many(2)));
    fs.writeFileSync(file, pretty([{}]));
    const read = readSessionsFile(file);
    expect(read.damaged).toBe(true);
    expect(read.records).toEqual([{}, ...many(2)]);
    expect(kept()).toHaveLength(1);
  });

  it('a missing file with a backup is read from the backup', () => {
    fs.writeFileSync(`${file}.bak`, pretty(many(2)));
    const read = readSessionsFile(file);
    expect(read).toMatchObject({ damaged: true });
    expect(keysOf(read.records)).toEqual(['C1:0.1', 'C1:1.1']);
  });

  it('keeps one copy of the same damage, however many times it is read', () => {
    fs.writeFileSync(file, 'broken');
    readSessionsFile(file);
    readSessionsFile(file);
    expect(kept()).toHaveLength(1);
  });

  it('something else under the name of the kept copy is not taken for it', () => {
    fs.writeFileSync(file, 'broken');
    readSessionsFile(file);
    const copy = path.join(dir, kept()[0]);
    fs.rmSync(copy);

    fs.writeFileSync(copy, 'other');
    expect(readSessionsFile(file).unkept).toEqual([]);
    expect(fs.readFileSync(copy, 'utf-8')).toBe('broken');

    fs.rmSync(copy);
    fs.mkdirSync(copy);
    expect(readSessionsFile(file).unkept).toEqual([file]);
  });

  it('a file that is a link: the text is kept, not another link to it', () => {
    const target = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(target, 'damaged');
    fs.symlinkSync(target, file);
    expect(readSessionsFile(file).unkept).toEqual([]);
    fs.rmSync(target);
    expect(kept()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, kept()[0]), 'utf-8')).toBe('damaged');
  });

  it('a damaged backup is kept too, and its whole records are used', () => {
    fs.writeFileSync(file, 'broken');
    fs.writeFileSync(`${file}.bak`, pretty(many(3)).slice(0, -20));
    const read = readSessionsFile(file);
    expect(keysOf(read.records)).toEqual(['C1:0.1', 'C1:1.1']);
    expect(kept()).toHaveLength(2);
  });

  it('a file that cannot be read at all is kept, not taken for an empty one', () => {
    fs.mkdirSync(file); // reading a directory fails with EISDIR, for root too
    fs.writeFileSync(`${file}.bak`, pretty(many(2)));
    const read = readSessionsFile(file);
    expect(read.damaged).toBe(true);
    expect(read.records).toHaveLength(2);
    expect(kept()).toHaveLength(1);
  });
});

describe('SessionsFileBackup', () => {
  it('writes the first saved text, then waits for the interval', () => {
    const backup = new SessionsFileBackup(file, 1000);
    backup.renew('[1]', 0o600, '', 10_000);
    backup.renew('[2]', 0o600, '', 10_500);
    expect(fs.readFileSync(`${file}.bak`, 'utf-8')).toBe('[1]');
    backup.renew('[3]', 0o600, '', 11_000);
    expect(fs.readFileSync(`${file}.bak`, 'utf-8')).toBe('[3]');
    expect(fs.statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
  });

  it('is flushed under its name', () => {
    let flushed = '';
    vi.mocked(fsyncDir).mockImplementationOnce(() => {
      flushed = fs.readFileSync(`${file}.bak`, 'utf-8');
    });
    new SessionsFileBackup(file, 1000).renew('[1]', 0o600, '', 10_000);
    expect(flushed).toBe('[1]');
    expect(fsyncDir).toHaveBeenLastCalledWith(dir);
  });

  it('is written for a file that is read-only too', () => {
    new SessionsFileBackup(file, 1000).renew('[1]', 0o400, '', 10_000);
    expect(fs.statSync(`${file}.bak`).mode & 0o777).toBe(0o400);
  });

  it('does not wait when what must be kept changed', () => {
    const backup = new SessionsFileBackup(file, 1000);
    backup.renew('[1]', 0o600, '', 10_000);
    backup.renew('[2]', 0o600, 'C1:1.1', 10_001);
    expect(fs.readFileSync(`${file}.bak`, 'utf-8')).toBe('[2]');
  });

  it('a clock that went back does not stop the backups', () => {
    const backup = new SessionsFileBackup(file, 1000);
    backup.renew('[1]', 0o600, '', 10_000);
    backup.renew('[2]', 0o600, '', 1_000);
    expect(fs.readFileSync(`${file}.bak`, 'utf-8')).toBe('[2]');
  });

  it('a failed backup is not an error of the save, and leaves no temp file', () => {
    fs.mkdirSync(`${file}.bak`);
    fs.writeFileSync(path.join(`${file}.bak`, 'x'), '');
    const backup = new SessionsFileBackup(file, 1000);
    backup.renew('[1]', 0o600, '', 10_000);
    expect(fs.readdirSync(dir)).toEqual(['sessions.json.bak']);
    // The next save writes it, however soon.
    fs.rmSync(`${file}.bak`, { recursive: true });
    backup.renew('[2]', 0o600, '', 10_001);
    expect(fs.readFileSync(`${file}.bak`, 'utf-8')).toBe('[2]');
  });
});
