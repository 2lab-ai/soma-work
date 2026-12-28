/** .prd/49 §6 (#1723) — what waits behind a card's tabs, and how far each person has seen it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TabNoticeStore } from '../tab-notices';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-notices-'));
  dirs.push(dir);
  const moved = vi.fn();
  return { store: new TabNoticeStore(dir, moved), again: () => new TabNoticeStore(dir), moved, dir };
}
const counts = (s: TabNoticeStore, who: string, cid = 'c1') => {
  const { log, changes } = s.of(cid, who);
  return [log.count, changes.count];
};

describe('TabNoticeStore', () => {
  it('A12 — errors wait for each person until they looked; a new one counts from there', () => {
    const { store, moved } = setup();
    expect(counts(store, 'U1')).toEqual([0, 0]);
    store.errorLogged('c1', 12);
    store.errorLogged('c1', 20);
    expect(counts(store, 'U1')).toEqual([2, 0]);
    expect(moved.mock.calls).toEqual([
      ['c1', undefined],
      ['c1', undefined],
    ]);
    store.see('c1', 'U1', 'log', store.of('c1', 'U1').log.upTo);
    expect(counts(store, 'U1')).toEqual([0, 0]);
    expect(counts(store, 'U2')).toEqual([2, 0]);
    expect(moved.mock.calls.slice(-1)).toEqual([['c1', 'U1']]);
    store.errorLogged('c1', 31);
    expect(counts(store, 'U1')).toEqual([1, 0]);
    expect(counts(store, 'U1', 'other')).toEqual([0, 0]);
  });

  it('a look covers what the person had been shown, not an error that came after', () => {
    const { store, moved } = setup();
    store.errorLogged('c1', 1);
    const { upTo } = store.of('c1', 'U1').log;
    store.errorLogged('c1', 2);
    store.see('c1', 'U1', 'log', upTo);
    expect(counts(store, 'U1')).toEqual([1, 0]);
    // A mark beyond what there is would hide what is still to come: not taken. Nor is one that goes back.
    moved.mockClear();
    store.see('c1', 'U1', 'log', 999);
    store.see('c1', 'U1', 'log', 0);
    expect(counts(store, 'U1')).toEqual([1, 0]);
    expect(moved).not.toHaveBeenCalled();
  });

  it('a failed read of the changes waits until it is seen, or a later one reads everything', () => {
    const { store, moved } = setup();
    store.changesRead('c1', undefined);
    expect(moved).not.toHaveBeenCalled();
    store.changesRead('c1', 5_000);
    expect(counts(store, 'U1')).toEqual([0, 1]);
    store.see('c1', 'U1', 'changes', 5_000);
    expect([counts(store, 'U1'), counts(store, 'U2')]).toEqual([
      [0, 0],
      [0, 1],
    ]);
    store.changesRead('c1', 9_000);
    expect(counts(store, 'U1')).toEqual([0, 1]);
    store.changesRead('c1', undefined);
    expect([counts(store, 'U1'), counts(store, 'U2')]).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  it('is on disk: another process counts the same', () => {
    const { store, again } = setup();
    store.errorLogged('c1', 1);
    store.errorLogged('c1', 2);
    store.see('c1', 'U1', 'log', 1 + 1);
    store.errorLogged('c1', 3);
    expect([counts(again(), 'U1'), counts(again(), 'U2')]).toEqual([
      [1, 0],
      [3, 0],
    ]);
  });

  it('keeps the newest errors; an unsafe id is neither read nor written; a damaged file starts over', () => {
    const { store, again, dir } = setup();
    for (let seq = 1; seq <= 250; seq++) store.errorLogged('c1', seq);
    expect(store.of('c1', 'U1').log).toEqual({ count: 200, upTo: 250 });
    store.errorLogged('../x', 1);
    expect(counts(store, 'U1', '../x')).toEqual([0, 0]);
    expect(fs.readdirSync(path.dirname(dir)).includes('x.json')).toBe(false);
    fs.writeFileSync(path.join(dir, 'c1.json'), '{');
    fs.rmSync(path.join(dir, 'c1.json.bak'), { force: true });
    const fresh = again();
    expect(counts(fresh, 'U1')).toEqual([0, 0]);
    fresh.errorLogged('c1', 251);
    expect(counts(fresh, 'U1')).toEqual([1, 0]);
  });
});
