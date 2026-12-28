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
      ['c1', 'log', undefined],
      ['c1', 'log', undefined],
    ]);
    store.see('c1', 'U1', 'log', store.of('c1', 'U1').log.upTo);
    expect(counts(store, 'U1')).toEqual([0, 0]);
    expect(counts(store, 'U2')).toEqual([2, 0]);
    expect(moved.mock.calls.slice(-1)).toEqual([['c1', 'log', 'U1']]);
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
    // Everyone hears of a failed read, and of its end; a look is one person's.
    expect(moved.mock.calls).toEqual([
      ['c1', 'changes', undefined],
      ['c1', 'changes', 'U1'],
      ['c1', 'changes', undefined],
      ['c1', 'changes', undefined],
    ]);
  });

  it('each failed read is a new one, also when the clock stood still or was set back', () => {
    const { store } = setup();
    store.changesRead('c1', 5_000);
    store.see('c1', 'U1', 'changes', store.of('c1', 'U1').changes.upTo);
    store.changesRead('c1', 5_000);
    expect(counts(store, 'U1')).toEqual([0, 1]);
    store.see('c1', 'U1', 'changes', store.of('c1', 'U1').changes.upTo);
    // Whole in between: what was seen is still remembered.
    store.changesRead('c1', undefined);
    store.changesRead('c1', 1_000);
    expect(counts(store, 'U1')).toEqual([0, 1]);
  });

  it('two failed reads in one moment, a look at the first on its way: the second still waits', () => {
    for (const between of [false, true]) {
      const { store, moved } = setup();
      store.changesRead('c1', 5_000);
      const first = store.of('c1', 'U1').changes.upTo;
      if (between) store.changesRead('c1', undefined);
      store.changesRead('c1', 5_000);
      moved.mockClear();
      store.see('c1', 'U1', 'changes', first);
      expect(counts(store, 'U1')).toEqual([0, 1]);
      // It clears nothing, so nothing is written or told either.
      expect(moved).not.toHaveBeenCalled();
    }
  });

  it('a look that cannot be written is not taken, and nobody is told; what waits is held all the same', () => {
    const { store, moved, dir } = setup();
    store.errorLogged('c1', 1);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'a file where the folder was');
    moved.mockClear();
    expect(() => store.see('c1', 'U1', 'log', 1)).toThrow();
    expect(counts(store, 'U1')).toEqual([1, 0]);
    expect(moved).not.toHaveBeenCalled();
    store.errorLogged('c1', 2);
    expect(counts(store, 'U1')).toEqual([2, 0]);
    expect(moved).toHaveBeenCalledTimes(1);
    fs.rmSync(dir);
    store.see('c1', 'U1', 'log', 2);
    expect([counts(store, 'U1'), counts(store, 'U2')]).toEqual([
      [0, 0],
      [2, 0],
    ]);
  });

  it('only what went wrong waits: the work log’s other entries are not news', () => {
    const { store, moved } = setup();
    for (const kind of ['instruction', 'narration', 'tool', 'tool_result', 'final', 'notice', 'permission'])
      store.logged('c1', { kind, seq: 3 });
    expect(moved).not.toHaveBeenCalled();
    store.logged('c1', { kind: 'error', seq: 4 });
    expect(store.of('c1', 'U1').log).toEqual({ count: 1, upTo: 4 });
  });

  it('a file whose numbers are none is damaged too: its last good copy is read', () => {
    for (const bad of [
      { version: 1, errors: [1], changes: { at: 'soon', failed: true }, seen: {} },
      { version: 1, errors: [1], changes: { at: 1 }, seen: {} },
      // (A number no look could ever name.)
      { version: 1, errors: [1.5], seen: {} },
      { version: 1, errors: [1], changes: { at: -1, failed: true }, seen: {} },
      { version: 1, errors: [1], seen: { U1: { log: '9' } } },
      { version: 1, errors: [1], seen: { U1: null } },
      { version: 1, errors: [1], seen: [] },
    ]) {
      const { store, again, dir } = setup();
      store.errorLogged('c1', 1);
      store.errorLogged('c1', 2);
      fs.writeFileSync(path.join(dir, 'c1.json'), JSON.stringify(bad));
      expect(again().of('c1', 'U1')).toEqual({ log: { count: 1, upTo: 1 }, changes: { count: 0, upTo: 0 } });
    }
  });

  it('makes its folder with the first thing there is to keep', () => {
    const { dir } = setup();
    const nested = path.join(dir, 'not', 'there', 'yet');
    new TabNoticeStore(nested).errorLogged('c1', 1);
    expect(new TabNoticeStore(nested).of('c1', 'U1').log.count).toBe(1);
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
    const { dir: root } = setup();
    const dir = path.join(root, 'store');
    const store = new TabNoticeStore(dir);
    const again = () => new TabNoticeStore(dir);
    for (let seq = 1; seq <= 250; seq++) store.errorLogged('c1', seq);
    expect(store.of('c1', 'U1').log).toEqual({ count: 200, upTo: 250 });
    store.errorLogged('../x', 1);
    expect(counts(store, 'U1', '../x')).toEqual([0, 0]);
    expect(fs.readdirSync(root)).toEqual(['store']);
    fs.writeFileSync(path.join(dir, 'c1.json'), '{');
    fs.rmSync(path.join(dir, 'c1.json.bak'), { force: true });
    const fresh = again();
    expect(counts(fresh, 'U1')).toEqual([0, 0]);
    fresh.errorLogged('c1', 251);
    expect(counts(fresh, 'U1')).toEqual([1, 0]);
  });
});
