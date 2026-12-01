import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTaskOfFolder, LeftoverKeeper } from '../leftover-keeper';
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

  it('the same processes again write nothing; a task with nothing left is forgotten', () => {
    const { b, timers } = book(live, '/nonexistent/never-written.json');
    const s = snapshot(session('A', [proc(200, 100, 'root'), proc(300, 200, 'child')]));
    b.noteSample(s);
    b.noteSample(s);
    expect(timers).toHaveLength(1);
    b.noteSample(snapshot());
    expect(b.metaOf('Z')).toBeUndefined();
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
      taskOfFolder: (ownerId, folder) =>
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
});

describe('findTaskOfFolder (#1555)', () => {
  it('a live task working in the folder, else the latest archived one of the same owner, else none', () => {
    const live = [
      { sessionKey: 'L', ownerId: 'UA1', title: '진행 중', sessionWorkingDir: '/tmp/UA1/session_5_live' },
      { sessionKey: 'X', ownerId: 'UB2', title: '남의 것', sessionWorkingDir: '/tmp/UA1/session_6_old' },
    ];
    const archived = [
      {
        sessionKey: 'OLD',
        ownerId: 'UA1',
        title: '처음 닫힘',
        sessionWorkingDir: '/tmp/UA1/session_6_old',
        archivedAt: 1,
      },
      {
        sessionKey: 'OLD',
        ownerId: 'UA1',
        title: '다시 닫힘',
        sessionWorkingDir: '/tmp/UA1/session_6_old/',
        archivedAt: 2,
      },
    ];
    expect(findTaskOfFolder('UA1', 'session_5_live', live, archived)).toEqual({
      sessionKey: 'L',
      meta: { ownerId: 'UA1', title: '진행 중' },
    });
    expect(findTaskOfFolder('UA1', 'session_6_old', live, archived)).toEqual({
      sessionKey: 'OLD',
      meta: { ownerId: 'UA1', title: '다시 닫힘' },
    });
    expect(findTaskOfFolder('UA1', 'session_7_none', live, archived)).toBeUndefined();
  });
});
