import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type FolderTask, findTaskOfFolder, LeftoverKeeper } from '../leftover-keeper';
import { detachedPids, LeftoverBook, type LeftoverMeta } from '../leftovers';
import { parseStrayPs, scanStrays, strayKey, taskBaseDirs, taskFolderOf } from '../stray-scan';
import type { NodeCapacity, NodeProcessSnapshot, ProcessSample, SessionProcessDetail } from '../types';

const node: NodeCapacity = {
  nodeId: 'n1',
  platform: 'darwin',
  cpuCount: 8,
  cpuBusyPercent: 20,
  loadAvg1: 1,
  totalMemBytes: 16e9,
  availableMemBytes: 8e9,
};

function proc(pid: number, ppid: number, role: ProcessSample['role'], cpu = 0, rss = 1_000): ProcessSample {
  return {
    pid,
    ppid,
    startToken: `start-${pid}`,
    depth: role === 'root' ? 0 : 1,
    role,
    state: 'sleeping',
    cpuPercent: cpu,
    rssBytes: rss,
    name: `p${pid}`,
    command: `cmd ${pid}`,
    cwd: '/tmp/U1/session_1_a',
  };
}

function session(sessionKey: string, processes: ProcessSample[]): SessionProcessDetail {
  return {
    sessionKey,
    nodeId: 'n1',
    rootAlive: processes.some((p) => p.role === 'root'),
    processCount: processes.length,
    stoppedCount: 0,
    cpuPercent: processes.reduce((n, p) => n + p.cpuPercent, 0),
    rssBytes: processes.reduce((n, p) => n + p.rssBytes, 0),
    sampledAt: 1,
    processes,
  };
}

function snapshot(...sessions: SessionProcessDetail[]): NodeProcessSnapshot {
  return { node, sampledAt: 1, sessions, unattributed: { processCount: 1, cpuPercent: 0.5, rssBytes: 10 } };
}

const live: Record<string, LeftoverMeta> = {
  A: { ownerId: 'U1', ownerName: 'Zhuge', title: '작업 A' },
  B: { ownerId: 'U2', ownerName: 'Elon', title: '작업 B' },
};

function book(lookup: Record<string, LeftoverMeta> = live, file: string | null = null) {
  const timers: Array<() => void> = [];
  const b = new LeftoverBook({
    file,
    lookup: (k) => lookup[k],
    now: () => 1_000,
    setTimer: (fn) => {
      timers.push(fn);
      return fn;
    },
    clearTimer: () => {},
  });
  return { b, timers };
}

describe('detachedPids (#1555)', () => {
  it('an orphan and everything under it; a root’s live children are not', () => {
    const tree = session('A', [
      proc(200, 100, 'root'),
      proc(300, 200, 'child'),
      proc(400, 1, 'orphan'),
      proc(500, 400, 'child'),
    ]);
    expect([...detachedPids(tree)].sort()).toEqual([400, 500]);
  });
});

describe('LeftoverBook (#1555)', () => {
  it('the view: a live task’s orphan subtree is a leftover, a closed task’s processes all are, totals add up', () => {
    const board: Record<string, LeftoverMeta> = { ...live, C: { ownerId: 'U1', title: '작업 C' } };
    const { b } = book(board);
    const a = session('A', [proc(200, 100, 'root', 5), proc(300, 200, 'child', 1), proc(400, 1, 'orphan', 90, 5_000)]);
    const c = session('C', [proc(700, 1, 'orphan', 100, 7_000), proc(710, 700, 'child', 0, 3_000)]);
    b.noteSample(snapshot(a, c));
    // C's card closes: the board no longer has it, the book kept whose it was.
    delete board.C;
    const v = b.view(snapshot(a, c));
    expect(v.tasks.map((t) => t.sessionKey)).toEqual(['C', 'A']); // busiest first
    const tc = v.tasks[0];
    expect([tc.live, tc.rootAlive, tc.ownerId, tc.title, tc.leftoverCount]).toEqual([false, false, 'U1', '작업 C', 2]);
    const ta = v.tasks[1];
    expect(ta.live).toBe(true);
    expect(ta.processes.map((p) => [p.pid, p.leftover])).toEqual([
      [200, false],
      [300, false],
      [400, true],
    ]);
    expect([ta.leftoverCount, ta.leftoverCpuPercent, ta.leftoverRssBytes]).toEqual([1, 90, 5_000]);
    expect(v.totals).toEqual({ processCount: 5, cpuPercent: 196, rssBytes: 17_000 });
    expect(v.leftovers).toEqual({ processCount: 3, cpuPercent: 190, rssBytes: 15_000 });
    expect(v.unattributed).toEqual({ processCount: 1, cpuPercent: 0.5, rssBytes: 10 });
  });

  it('a closed card whose Claude Code still lingers: all of it is a leftover, its Claude Code included', () => {
    const board: Record<string, LeftoverMeta> = { D: { ownerId: 'U1', title: '작업 D' } };
    const { b } = book(board);
    const d = session('D', [proc(800, 100, 'root'), proc(810, 800, 'child')]);
    b.noteSample(snapshot(d));
    delete board.D;
    const t = b.view(snapshot(d)).tasks[0];
    expect([t.live, t.rootAlive]).toEqual([false, true]);
    expect(t.processes.map((p) => [p.pid, p.leftover])).toEqual([
      [800, true],
      [810, true],
    ]);
  });

  it('a live task whose Claude Code exited: everything left is a leftover', () => {
    const { b } = book();
    const v = b.view(snapshot(session('A', [proc(300, 1, 'orphan'), proc(310, 300, 'child')])));
    expect(v.tasks[0].processes.every((p) => p.leftover)).toBe(true);
    expect([v.tasks[0].live, v.tasks[0].rootAlive]).toEqual([true, false]);
  });

  it('records every task process but the live Claude Code, with its owner; round-trips through its file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'leftovers-'));
    const file = join(dir, 'process-leftovers.json');
    const { b, timers } = book(live, file);
    b.noteSample(snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child'), proc(400, 1, 'orphan')])));
    expect(timers).toHaveLength(1); // a write is scheduled, not done per sample
    timers[0]();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.entries.map((e: { pid: number }) => e.pid)).toEqual([300, 400]);
    expect(saved.sessions.A).toEqual(live.A);
    // A restart: the task is gone from the board, its record brings the processes and their owner back.
    const { b: next } = book({}, file);
    expect(next.load().map((e) => [e.sessionKey, e.pid, e.startToken])).toEqual([
      ['A', 300, 'start-300'],
      ['A', 400, 'start-400'],
    ]);
    expect(next.metaOf('A')).toEqual(live.A);
    expect(next.isLive('A')).toBe(false);
  });

  it('the same processes again, after the first write, write nothing', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'leftovers-same-')), 'process-leftovers.json');
    const { b, timers } = book(live, file);
    const s = snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')]));
    b.noteSample(s);
    timers[0]();
    expect(existsSync(file)).toBe(true);
    b.noteSample(s);
    b.noteSample(s);
    expect(timers).toHaveLength(1);
  });

  it('a closed task with nothing left is forgotten, owner and all, once a minute has shown nothing', () => {
    const lookup: Record<string, LeftoverMeta> = { ...live };
    let now = 1_000;
    const b = new LeftoverBook({ file: null, lookup: (k) => lookup[k], now: () => now });
    b.noteSample(snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')])));
    Reflect.deleteProperty(lookup, 'A'); // the card closed
    expect(b.metaOf('A')).toEqual(live.A); // kept while its processes run
    b.noteSample(snapshot());
    now += 59_000;
    b.noteSample(snapshot());
    expect(b.metaOf('A')).toEqual(live.A); // a missed row is not the end of a task
    now += 1_000;
    b.noteSample(snapshot());
    expect(b.metaOf('A')).toBeUndefined();
  });

  it('a closed card’s lingering Claude Code is recorded too (the live one is not)', () => {
    const lookup: Record<string, LeftoverMeta> = { ...live };
    const file = join(mkdtempSync(join(tmpdir(), 'leftovers-root-')), 'process-leftovers.json');
    const { b, timers } = book(lookup, file);
    const tree = snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')]));
    b.noteSample(tree);
    timers[0]();
    expect(JSON.parse(readFileSync(file, 'utf8')).entries.map((e: { pid: number }) => e.pid)).toEqual([300]);
    Reflect.deleteProperty(lookup, 'A'); // the card closed, its Claude Code lingers
    b.noteSample(tree);
    timers[1]();
    expect(JSON.parse(readFileSync(file, 'utf8')).entries.map((e: { pid: number }) => e.pid)).toEqual([200, 300]);
  });

  it('a write that failed is tried again on a later sample though nothing changed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'leftovers-retry-'));
    const blocker = join(dir, 'sub');
    writeFileSync(blocker, 'a file where the folder should be'); // every write fails (ENOTDIR)
    const file = join(blocker, 'process-leftovers.json');
    const { b, timers } = book(live, file);
    const s = snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')]));
    b.noteSample(s);
    timers[0]();
    expect(existsSync(file)).toBe(false);
    renameSync(blocker, join(dir, 'moved-away')); // the storage recovers
    mkdirSync(blocker);
    b.noteSample(s);
    expect(timers).toHaveLength(2);
    timers[1]();
    expect(JSON.parse(readFileSync(file, 'utf8')).entries.map((e: { pid: number }) => e.pid)).toEqual([300]);
    b.noteSample(s);
    expect(timers).toHaveLength(2); // written: nothing more to do
  });

  it('a record missing its lists, or holding a task without an owner or an entry without its pid, is damaged: the backup is read instead', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'leftovers-bak-')), 'process-leftovers.json');
    const good = {
      version: 1,
      savedAt: 1,
      sessions: { OLD: { ownerId: 'U1', title: '닫힌 작업' } },
      entries: [{ sessionKey: 'OLD', pid: 321, startToken: 's', depth: 2, ppid: 300 }],
    };
    writeFileSync(`${file}.bak`, JSON.stringify(good));
    for (const bad of [
      { version: 1, savedAt: 2, sessions: {}, entries: {} },
      { version: 1, savedAt: 2, entries: [] },
      { ...good, savedAt: 2, sessions: { OLD: {} } },
      { ...good, savedAt: 2, entries: [{ sessionKey: 'OLD', startToken: 's', depth: 2, ppid: 300 }] },
    ]) {
      writeFileSync(file, JSON.stringify(bad));
      const { b } = book({}, file);
      expect(b.load().map((e) => [e.sessionKey, e.pid])).toEqual([['OLD', 321]]);
      expect(b.metaOf('OLD')).toEqual(good.sessions.OLD);
    }
  });

  it('an unreadable record is never overwritten', () => {
    const dir = mkdtempSync(join(tmpdir(), 'leftovers-bad-'));
    const file = join(dir, 'process-leftovers.json');
    writeFileSync(file, '{"version": 9}');
    const { b } = book(live, file);
    expect(b.load()).toEqual([]);
    b.noteSample(snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')])));
    b.flush();
    expect(readFileSync(file, 'utf8')).toBe('{"version": 9}');
  });

  it('a record a newer soma-work wrote is neither read from its backup nor overwritten (a rollback)', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'leftovers-newer-')), 'process-leftovers.json');
    const newer = JSON.stringify({ version: 2, savedAt: 9, tasks: [] });
    writeFileSync(file, newer);
    writeFileSync(
      `${file}.bak`,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        sessions: { OLD: { ownerId: 'U1' } },
        entries: [{ sessionKey: 'OLD', pid: 321, startToken: 's', depth: 2, ppid: 300 }],
      }),
    );
    const { b } = book(live, file);
    expect(b.load()).toEqual([]);
    b.noteSample(snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')])));
    b.flush();
    expect(readFileSync(file, 'utf8')).toBe(newer);
  });

  it('a restored task keeps its owner and record through a sample begun before the hand-back', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'leftovers-restore-')), 'process-leftovers.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        sessions: { OLD: { ownerId: 'U1', title: '닫힌 작업' } },
        entries: [{ sessionKey: 'OLD', pid: 321, startToken: 'start-321', depth: 2, ppid: 1 }],
      }),
    );
    let now = 1_000;
    const b = new LeftoverBook({
      file,
      lookup: () => undefined,
      now: () => now,
      setTimer: () => 0,
      clearTimer: () => {},
    });
    expect(b.load()).toHaveLength(1);
    // The monitor was already sampling: its first sample after the hand-back does not show OLD.
    now += 5_000;
    b.noteSample(snapshot());
    expect(b.metaOf('OLD')).toEqual({ ownerId: 'U1', title: '닫힌 작업' });
    b.flush();
    expect(JSON.parse(readFileSync(file, 'utf8')).entries.map((e: { pid: number }) => e.pid)).toEqual([321]);
    // The next sample shows it: recorded under its owner as before.
    now += 5_000;
    b.noteSample(snapshot(session('OLD', [proc(321, 1, 'orphan')])));
    expect(b.view(snapshot(session('OLD', [proc(321, 1, 'orphan')]))).tasks[0]).toMatchObject({
      sessionKey: 'OLD',
      ownerId: 'U1',
      title: '닫힌 작업',
    });
  });

  it('a closed task whose rows ps missed for a sample keeps its owner', () => {
    const lookup: Record<string, LeftoverMeta> = { ...live };
    let now = 1_000;
    const b = new LeftoverBook({ file: null, lookup: (k) => lookup[k], now: () => now });
    const tree = snapshot(session('A', [proc(400, 1, 'orphan')]));
    b.noteSample(tree);
    Reflect.deleteProperty(lookup, 'A'); // the card closed; 400 runs on
    now += 5_000;
    b.noteSample(snapshot()); // ps skipped 400's row this once (the sampler still remembers it)
    now += 5_000;
    b.noteSample(tree);
    expect(b.view(tree).tasks[0]).toMatchObject({ sessionKey: 'A', ownerId: 'U1', live: false });
  });
});

describe('stray scan (#1555)', () => {
  it('parses ps -A pid, ppid, uid, lstart', () => {
    expect(parseStrayPs('  900     1   501 Mon Nov 30 09:00:00 2026\n  bad line\n')).toEqual([
      { pid: 900, ppid: 1, uid: 501, startToken: 'Mon Nov 30 09:00:00 2026' },
    ]);
  });

  it('a task folder is {base}/{userId}/…; macOS’s /private/tmp counts as /tmp', () => {
    const bases = taskBaseDirs('/tmp', (p) => (p === '/tmp' ? '/private/tmp' : p));
    expect(bases).toEqual(['/tmp', '/private/tmp']);
    expect(taskFolderOf('/private/tmp/U094E5L4A15/session_1795430524999_f5ea1515/x', bases)).toEqual({
      ownerId: 'U094E5L4A15',
      folder: 'session_1795430524999_f5ea1515',
    });
    expect(taskFolderOf('/tmp/U094E5L4A15', bases)).toEqual({ ownerId: 'U094E5L4A15', folder: '' });
    // A session folder on its way out keeps naming its session.
    expect(
      taskFolderOf(
        '/private/tmp/U094E5L4A15/.session_1795002975731_8c50a370.removing-1795172855771-30631d5c/tools',
        bases,
      ),
    ).toEqual({ ownerId: 'U094E5L4A15', folder: 'session_1795002975731_8c50a370' });
    expect(taskFolderOf('/tmp/U094E5L4A15/pr1099-r2-tree', bases)).toEqual({ ownerId: 'U094E5L4A15', folder: '' });
    expect(taskFolderOf('/tmp/claude-501/x', bases)).toBeNull();
    expect(taskFolderOf('/Users/z/work', bases)).toBeNull();
    expect(taskBaseDirs('')).toEqual([]);
  });

  it('takes only untracked PID-1 children of the daemon’s user in a task folder, and checks the start again', async () => {
    const table = [
      '  900     1   501 Mon Nov 30 09:00:00 2026', // ours, in a task folder
      '  901     1   501 Mon Nov 30 09:00:00 2026', // ours, cwd /
      '  902     1     0 Mon Nov 30 09:00:00 2026', // root's
      '  903   777   501 Mon Nov 30 09:00:00 2026', // has a parent
      '  904     1   501 Mon Nov 30 09:00:00 2026', // already in a tree
      '  905     1   501 Mon Nov 30 09:00:00 2026', // reused between the reads
    ].join('\n');
    const read: number[][] = [];
    const found = await scanStrays({
      runPs: async (args) => {
        if (args[0] === '-A') return table;
        return '  900 Mon Nov 30 09:00:00 2026\n  905 Tue Dec  1 09:00:00 2026\n';
      },
      readCwds: async (pids) => {
        read.push([...pids]);
        return new Map([
          [900, '/private/tmp/U1ABC/session_1_x/app'],
          [901, '/'],
          [905, '/tmp/U1ABC/session_1_x'],
        ]);
      },
      baseDirs: ['/tmp', '/private/tmp'],
      uid: 501,
      tracked: (pid) => pid === 904,
    });
    expect(read).toEqual([[900, 901, 905]]);
    expect(found).toEqual([
      {
        pid: 900,
        ppid: 1,
        startToken: 'Mon Nov 30 09:00:00 2026',
        cwd: '/private/tmp/U1ABC/session_1_x/app',
        ownerId: 'U1ABC',
        folder: 'session_1_x',
      },
    ]);
  });

  it('a start-time re-read that fails fails the scan (not zero matches)', async () => {
    await expect(
      scanStrays({
        runPs: async (args) => {
          if (args[0] === '-A') return '  900     1   501 Mon Nov 30 09:00:00 2026';
          throw new Error('ps timed out');
        },
        readCwds: async () => new Map([[900, '/tmp/U1ABC/session_1_x']]),
        baseDirs: ['/tmp'],
        uid: 501,
        tracked: () => false,
      }),
    ).rejects.toThrow('ps timed out');
  });
});

describe('LeftoverKeeper (#1555)', () => {
  function fakeMonitor() {
    const adopted: Array<{ sessionKey: string; pid: number }> = [];
    let listener: ((s: NodeProcessSnapshot) => void) | null = null;
    return {
      adopted,
      emit: (s: NodeProcessSnapshot) => listener?.(s),
      monitor: {
        adopt: (entries: ReadonlyArray<{ sessionKey: string; pid: number }>) => adopted.push(...entries),
        tracks: () => false,
        onSample: (l: (s: NodeProcessSnapshot) => void) => {
          listener = l;
          return () => {
            listener = null;
          };
        },
      },
    };
  }

  it('hands the record back at start, follows samples, files a stray under its live task or a stray key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeper-'));
    const file = join(dir, 'process-leftovers.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        savedAt: 1,
        sessions: { OLD: { ownerId: 'U1', title: '닫힌 작업' } },
        entries: [{ sessionKey: 'OLD', pid: 321, startToken: 's', depth: 2, ppid: 300 }],
      }),
    );
    const { monitor, adopted } = fakeMonitor();
    const b = new LeftoverBook({ file, lookup: (k) => live[k] });
    let now = 100_000;
    const keeper = new LeftoverKeeper({
      monitor,
      book: b,
      now: () => now,
      scan: {
        runPs: async (args) =>
          args[0] === '-A'
            ? '  900     1   501 Mon Nov 30 09:00:00 2026\n  901     1   501 Mon Nov 30 09:00:00 2026'
            : '  900 Mon Nov 30 09:00:00 2026\n  901 Mon Nov 30 09:00:00 2026',
        readCwds: async () =>
          new Map([
            [900, '/tmp/UA1/session_1_a'],
            [901, '/tmp/UB2/session_9_z'],
          ]),
        baseDirs: ['/tmp'],
        uid: 501,
      },
      taskOfFolder: async (ownerId, folder) =>
        ownerId === 'UA1' && folder === 'session_1_a' ? { sessionKey: 'A', meta: live.A } : undefined,
    });
    keeper.start();
    expect(adopted[0]).toMatchObject({ sessionKey: 'OLD', pid: 321 });
    expect(b.metaOf('OLD')).toEqual({ ownerId: 'U1', title: '닫힌 작업' });
    await keeper.scanNow(true);
    expect(adopted.slice(1).map((e) => [e.sessionKey, e.pid])).toEqual([
      ['A', 900],
      [strayKey('UB2', 'session_9_z'), 901],
    ]);
    expect(b.metaOf(strayKey('UB2', 'session_9_z'))).toEqual({ ownerId: 'UB2', title: 'session_9_z', stray: true });
    // Within 10 s a second ask does not scan again.
    now += 5_000;
    expect(await keeper.scanNow()).toBe(0);
    keeper.stop();
  });

  it('a stray keeps its owner across a sample that began before its adoption, and in the record', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'keeper-race-')), 'process-leftovers.json');
    const lookup: Record<string, LeftoverMeta> = { ...live };
    const { monitor, emit } = fakeMonitor();
    let now = 100_000;
    const b = new LeftoverBook({
      file,
      lookup: (k) => lookup[k],
      now: () => now,
      setTimer: () => 0,
      clearTimer: () => {},
    });
    const keeper = new LeftoverKeeper({
      monitor,
      book: b,
      now: () => now,
      scan: {
        runPs: async (args) =>
          args[0] === '-A'
            ? '  900     1   501 Mon Nov 30 09:00:00 2026\n  901     1   501 Mon Nov 30 09:00:00 2026'
            : '  900 Mon Nov 30 09:00:00 2026\n  901 Mon Nov 30 09:00:00 2026',
        readCwds: async () =>
          new Map([
            [900, '/tmp/UA1/session_1_a'],
            [901, '/tmp/UB2/session_9_z'],
          ]),
        baseDirs: ['/tmp'],
        uid: 501,
      },
      // 900 works in idle live task A's folder: no sample has shown A yet.
      taskOfFolder: async (ownerId, folder) =>
        ownerId === 'UA1' && folder === 'session_1_a' ? { sessionKey: 'A', meta: live.A } : undefined,
    });
    keeper.start();
    await keeper.scanNow(true);
    const stray = strayKey('UB2', 'session_9_z');
    // A sample that began before the adoption shows neither; A's card closes meanwhile.
    now += 2_000;
    emit(snapshot());
    Reflect.deleteProperty(lookup, 'A');
    now += 2_000;
    const after = snapshot(session('A', [proc(900, 1, 'orphan')]), session(stray, [proc(901, 1, 'orphan')]));
    emit(after);
    expect(b.view(after).tasks.map((t) => [t.sessionKey, t.ownerId, t.stray])).toEqual([
      ['A', 'U1', false],
      [stray, 'UB2', true],
    ]);
    keeper.stop(); // writes the record
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.sessions.A).toEqual(live.A);
    expect(saved.sessions[stray]).toEqual({ ownerId: 'UB2', title: 'session_9_z', stray: true });
    const { b: next } = book({}, file);
    expect(next.load().map((e) => [e.sessionKey, e.pid])).toEqual([
      ['A', 900],
      [stray, 901],
    ]);
  });

  it('a scan whose folder read fails as a whole is logged, not taken for zero matches', async () => {
    const { monitor } = fakeMonitor();
    const warnings: string[] = [];
    const keeper = new LeftoverKeeper({
      monitor,
      book: new LeftoverBook({ file: null, lookup: () => undefined }),
      scan: {
        runPs: async () => '  900     1   501 Mon Nov 30 09:00:00 2026',
        readCwds: async () => {
          throw new Error('lsof timed out');
        },
        baseDirs: ['/tmp'],
        uid: 501,
      },
      taskOfFolder: async () => undefined,
      logger: { info: () => {}, warn: (msg, meta) => warnings.push(`${msg} ${JSON.stringify(meta)}`) },
    });
    expect(await keeper.scanNow(true)).toBe(0);
    expect(warnings.join('\n')).toContain('lsof timed out');
  });

  it('looks a folder up once for all processes a task left in it', async () => {
    const { monitor, adopted } = fakeMonitor();
    const { b } = book(live);
    const taskOfFolder = vi.fn(async () => ({ sessionKey: 'A', meta: live.A }));
    const starts = '  900 Mon Nov 30 09:00:00 2026\n  901 Mon Nov 30 09:00:00 2026';
    const keeper = new LeftoverKeeper({
      monitor,
      book: b,
      scan: {
        runPs: async (args) => (args[0] === '-A' ? starts.replace(/(90\d)/g, '$1 1 501') : starts),
        readCwds: async () => new Map([900, 901].map((pid) => [pid, '/tmp/UA1/session_1_a'])),
        baseDirs: ['/tmp'],
        uid: 501,
      },
      taskOfFolder,
    });
    expect(await keeper.scanNow(true)).toBe(2);
    expect(adopted.map((e) => [e.sessionKey, e.pid])).toEqual([
      ['A', 900],
      ['A', 901],
    ]);
    expect(taskOfFolder).toHaveBeenCalledTimes(1);
  });
});

describe('findTaskOfFolder (#1555)', () => {
  it('a live task working in the folder, else the latest archived one of the same owner, else none', async () => {
    const live = [
      { sessionKey: 'L', ownerId: 'UA1', title: '진행 중', sessionWorkingDir: '/tmp/UA1/session_5_live' },
      { sessionKey: 'X', ownerId: 'UB2', title: '남의 것', sessionWorkingDir: '/tmp/UA1/session_6_old' },
    ];
    // Newest first, as the archive store reads them.
    const archived = [
      { sessionKey: 'Y', ownerId: 'UB2', title: '남의 것', sessionWorkingDir: '/tmp/UA1/session_6_old' },
      { sessionKey: 'OLD', ownerId: 'UA1', title: '다시 닫힘', sessionWorkingDir: '/tmp/UA1/session_6_old/' },
      { sessionKey: 'OLD', ownerId: 'UA1', title: '처음 닫힘', sessionWorkingDir: '/tmp/UA1/session_6_old' },
    ];
    const newest = vi.fn(async (_since: number, is: (t: FolderTask) => boolean) => archived.find(is));
    expect(await findTaskOfFolder('UA1', 'session_5_live', live, newest)).toEqual({
      sessionKey: 'L',
      meta: { ownerId: 'UA1', title: '진행 중' },
    });
    expect(newest).not.toHaveBeenCalled();
    expect(await findTaskOfFolder('UA1', 'session_6_old', live, newest)).toEqual({
      sessionKey: 'OLD',
      meta: { ownerId: 'UA1', title: '다시 닫힘' },
    });
    expect(await findTaskOfFolder('UA1', 'session_7_none', live, newest)).toBeUndefined();
  });

  it('asks for no archive from before the folder was made, nor of a task closed more than 90 days ago', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const newest = vi.fn(async () => undefined);
    const since = async (folder: string) => {
      await findTaskOfFolder('UA1', folder, [], newest);
      return Date.now() - (newest.mock.lastCall as unknown as [number])[0];
    };
    expect(await since(`session_${Date.now() - 3 * DAY}_a`)).toBeCloseTo(3 * DAY, -4);
    expect(await since(`session_${Date.now() - 200 * DAY}_a`)).toBeCloseTo(90 * DAY, -4);
  });
});
