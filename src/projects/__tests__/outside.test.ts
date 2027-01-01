/** What a project may find and take in of a person's own tasks (.prd/50 O29): theirs only, at rest, and out again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { live, archive, processes } = vi.hoisted(() => ({
  live: vi.fn(),
  archive: { rows: [] as object[] },
  processes: {
    tasks: [] as object[],
    /** Found by the folder scan alone; undefined: nobody could look. */
    strays: new Set<string>() as Set<string> | undefined,
    since: [] as number[],
    fails: false,
    there: true,
    meanwhile: (() => {}) as () => unknown,
    partial: false,
    line: [] as string[],
  },
}));
vi.mock('../../user-task-queue/active', () => ({
  getActiveUserTaskQueue: () => ({
    queue: { snapshot: () => ({ entries: processes.line.map((sessionKey) => ({ sessionKey })) }) },
  }),
}));
vi.mock('../../conversation/dashboard', () => ({ liveCardOf: live, cardGoesOn: (key: string) => key === 'goes' }));
vi.mock('../../conversation/node-process-routes', () => ({
  getNodeProcessSource: () =>
    processes.there
      ? {
          fresh: async () => {
            processes.meanwhile();
            if (processes.fails) throw new Error('no sample');
            return processes.partial ? { partial: true } : {};
          },
          strayOf: async (since: number) => {
            processes.since.push(since);
            return processes.strays;
          },
          book: { view: () => ({ tasks: processes.tasks }) },
        }
      : undefined,
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({
    listRecent: () => {
      throw new Error('reads months of files at once, and keeps them');
    },
    async *newestFirst() {
      yield* archive.rows;
    },
    latest: (key: string) => archive.rows.find((row) => (row as { sessionKey: string }).sessionKey === key),
    latestByTaskId: (id: string) => archive.rows.find((row) => (row as { taskId: string }).taskId === id),
  }),
}));
vi.mock('../../channel-registry', async (original) => ({
  ...(await original<object>()),
  getChannel: (id: string) => ({ isPrivate: id === 'C0SHUT' }),
}));
vi.mock('../../config', async (original) => ({ ...(await original<object>()), getSandboxOffAllowed: () => true }));

import { openTestVault, type TestVault } from '../../test-utils/project-vault';
import { nothingLeftOf, setOutsideSessions, takeIn, takeOut, tasksOutside } from '../outside';
import { projectMembershipOf } from '../turn';
import type { Project } from '../vault';

const ME = 'U0ME';
let test: TestVault;
let project: Project;
let sessions: Map<string, Record<string, unknown>>;
const session = (key: string, taskId: string, over = {}) =>
  sessions.set(key, {
    ownerId: ME,
    channelId: 'C0OPEN',
    threadTs: key,
    taskId,
    title: `T ${taskId}`,
    lastActivity: new Date(5),
    ...over,
  });
const ids = async (who = ME) => (await tasksOutside(who)).map(({ taskId }) => taskId).sort();

beforeEach(() => {
  test = openTestVault();
  project = test.project(ME);
  sessions = new Map();
  archive.rows = [];
  Object.assign(processes, {
    tasks: [],
    strays: new Set(),
    since: [],
    fails: false,
    there: true,
    meanwhile: () => {},
    partial: false,
    line: [],
  });
  live.mockReturnValue({ column: 'idle', card: {} });
  setOutsideSessions(() => sessions as never);
});
afterEach(() => {
  setOutsideSessions(undefined);
  test.close();
});

describe('which tasks are found', () => {
  it('the person’s own that are in no project, live and closed, each once', async () => {
    session('a', 'live');
    session('b', 'theirs', { ownerId: 'U0OTHER' });
    session('c', 'mine-in-project');
    test.join(project, 'mine-in-project');
    session('d', 'epic', { kind: 'epic' });
    session('e', 'over', { terminated: true });
    session('f', 'shut', { channelId: 'C0SHUT' });
    const closed = { ownerId: ME, channelId: 'C0OPEN', lastActivity: '2026-01-01', archivedAt: 9 };
    archive.rows = [
      { ...closed, taskId: 'closed', sessionKey: 'z' },
      { ...closed, taskId: 'closed', sessionKey: 'z', archivedAt: 3 },
      // Its thread goes on under another number.
      { ...closed, taskId: 'before', sessionKey: 'a' },
      { ...closed, taskId: 'other', sessionKey: 'y', ownerId: 'U0OTHER' },
    ];
    expect(await ids()).toEqual(['closed', 'live', 'shut']);
    expect(await ids('U0OTHER')).toEqual(['other', 'theirs']);
    const mine = await tasksOutside(ME);
    expect(mine.find(({ taskId }) => taskId === 'shut')?.isPrivate).toBe(true);
    expect(mine.find(({ taskId }) => taskId === 'closed')).toMatchObject({
      closed: true,
      lastActivityAt: 9,
    });
  });
});

describe('at rest', () => {
  it('only when nothing of it runs, waits, or was left behind; not known is no', async () => {
    expect(await nothingLeftOf({ sessionKey: 'a', ownerId: ME }, () => 1)).toBe(true);
    expect(await nothingLeftOf({ sessionKey: 'goes', ownerId: ME }, () => 1)).toBe(false);
    for (const state of [
      undefined,
      { column: 'working', card: {} },
      { column: 'idle', card: { turnBusy: true } },
      { column: 'idle', card: { followups: { items: [{}] } } },
    ]) {
      live.mockReturnValue(state);
      expect(await nothingLeftOf({ sessionKey: 'a', ownerId: ME }, () => 1)).toBe(false);
    }
    live.mockReturnValue({ column: 'idle', card: {} });
    processes.tasks = [{ sessionKey: 'a', processCount: 1 }];
    expect(await nothingLeftOf({ sessionKey: 'a', ownerId: ME }, () => 1)).toBe(false);
    expect(await nothingLeftOf({ sessionKey: 'b', ownerId: ME }, () => 1)).toBe(true);
    // A turn starts while the processes are looked at.
    processes.meanwhile = () => live.mockReturnValue({ column: 'working', card: { turnBusy: true } });
    expect(await nothingLeftOf({ sessionKey: 'b', ownerId: ME }, () => 1)).toBe(false);
    processes.meanwhile = () => {};
    live.mockReturnValue({ column: 'idle', card: {} });
    processes.fails = true;
    expect(await nothingLeftOf({ sessionKey: 'b', ownerId: ME }, () => 1)).toBe(false);
    processes.there = false;
    expect(await nothingLeftOf({ sessionKey: 'b', ownerId: ME }, () => 1)).toBe(false);
  });
});

describe('in and out', () => {
  it('nothing goes in while a process is left that no tree holds, nor when nobody could look; a closed one neither', async () => {
    const began = Date.now() - 1;
    session('a', 't1');
    const closed = { channelId: 'C0OPEN', lastActivity: '2026-01-01', archivedAt: 9, title: 'Old', ownerId: ME };
    archive.rows = [{ ...closed, taskId: 't2', sessionKey: 'z' }];
    for (const strays of [new Set(['a', 'z']), undefined]) {
      processes.strays = strays;
      expect(await takeIn(project.id, 't1', ME)).toMatchObject({ ok: false, status: 409 });
      expect(await takeIn(project.id, 't2', ME)).toMatchObject({ ok: false, status: 409 });
    }
    // In the folder all tasks of a person share: it may be this one's.
    processes.strays = new Set(['stray:U0ME/-']);
    for (const id of ['t1', 't2']) expect(await takeIn(project.id, id, ME)).toMatchObject({ ok: false, status: 409 });
    // … also once it is known, and so found no more by the scan.
    processes.strays = new Set();
    processes.tasks = [{ sessionKey: 'stray:U0ME/-', processCount: 1 }];
    for (const id of ['t1', 't2']) expect(await takeIn(project.id, id, ME)).toMatchObject({ ok: false, status: 409 });
    processes.tasks = [{ sessionKey: 'stray:U0OTHER/-', processCount: 1 }];
    // What another person left in theirs is none of it.
    processes.strays = new Set(['b', 'stray:U0ME/session_9_z', 'stray:U0OTHER/-']);
    expect(await takeIn(project.id, 't1', ME)).toEqual({ ok: true });
    expect(await takeIn(project.id, 't2', ME)).toEqual({ ok: true });
    // The look is made now: one from before may have been made while the last turn still ran.
    expect(processes.since.every((since) => since >= began)).toBe(true);
  });

  it('nothing goes in with a request in its person’s line, a sample that lacks some, or a turn in between', async () => {
    session('a', 't1');
    archive.rows = [
      {
        ...{ channelId: 'C0OPEN', lastActivity: '2026-01-01', archivedAt: 9 },
        ownerId: ME,
        taskId: 't2',
        sessionKey: 'z',
      },
    ];
    const refused = async () => {
      for (const id of ['t1', 't2']) expect(await takeIn(project.id, id, ME)).toMatchObject({ ok: false, status: 409 });
    };
    processes.line = ['a', 'z'];
    await refused();
    processes.line = [];
    processes.partial = true;
    await refused();
    processes.partial = false;
    processes.meanwhile = () => session('a', 't1', { lastActivity: new Date(6) });
    expect(await takeIn(project.id, 't1', ME)).toMatchObject({ ok: false, status: 409 });
  });

  it('a closed one that was opened, run and closed again while it was looked at does not go in by that look', async () => {
    const closed = { channelId: 'C0OPEN', lastActivity: '2026-01-01', archivedAt: 9, ownerId: ME };
    archive.rows = [{ ...closed, taskId: 't2', sessionKey: 'z' }];
    processes.meanwhile = () => (archive.rows = [{ ...closed, archivedAt: 12, taskId: 't2', sessionKey: 'z' }]);
    expect(await takeIn(project.id, 't2', ME)).toMatchObject({ ok: false, status: 409 });
    processes.meanwhile = () => {};
    expect(await takeIn(project.id, 't2', ME)).toEqual({ ok: true });
  });

  it('a word that is taken back while it is looked at takes nothing in', async () => {
    session('a', 't1');
    const closed = { channelId: 'C0OPEN', lastActivity: '2026-01-01', archivedAt: 9, ownerId: ME };
    archive.rows = [{ ...closed, taskId: 't2', sessionKey: 'z' }];
    for (const id of ['t1', 't2']) {
      let wanted = true;
      processes.meanwhile = () => (wanted = false);
      expect(await takeIn(project.id, id, ME, () => wanted)).toMatchObject({ ok: false, status: 409 });
      expect(projectMembershipOf(id)).toBeUndefined();
    }
  });

  it('a thread goes in with its last card only', async () => {
    const closed = { channelId: 'C0OPEN', lastActivity: '2026-01-01', ownerId: ME, sessionKey: 'z' };
    archive.rows = [
      { ...closed, taskId: 'later', archivedAt: 9 },
      { ...closed, taskId: 'earlier', archivedAt: 3 },
    ];
    expect(await ids()).toEqual(['later']);
    expect(await takeIn(project.id, 'earlier', ME)).toMatchObject({ ok: false, status: 409 });
    session('z', 'now');
    expect(await takeIn(project.id, 'later', ME)).toMatchObject({ ok: false, status: 409 });
    sessions.delete('z');
    expect(await takeIn(project.id, 'later', ME)).toEqual({ ok: true });
  });

  it('one at rest goes in and comes out again; one that runs stays where it is', async () => {
    session('a', 't1');
    live.mockReturnValue({ column: 'working', card: {} });
    expect(await takeIn(project.id, 't1', ME)).toMatchObject({ ok: false, status: 409 });
    live.mockReturnValue({ column: 'idle', card: {} });
    expect(await takeIn(project.id, 't1', ME)).toEqual({ ok: true });
    expect(projectMembershipOf('t1')?.kind).toBe('project');
    expect(await ids()).toEqual([]);
    expect(takeOut(project.id, 't1', 'U0OTHER').ok).toBe(false);
    expect(takeOut(project.id, 't1', ME)).toMatchObject({ ok: true });
    expect(projectMembershipOf('t1')).toBeUndefined();
    expect(await ids()).toEqual(['t1']);
  });

  it('a closed one goes in as it is on record; nobody takes in another’s', async () => {
    const closed = { channelId: 'C0OPEN', lastActivity: '2026-01-01', archivedAt: 9, title: 'Old' };
    archive.rows = [
      { ...closed, ownerId: ME, taskId: 'mine', sessionKey: 'z' },
      { ...closed, ownerId: 'U0OTHER', taskId: 'theirs', sessionKey: 'y' },
    ];
    expect(await takeIn(project.id, 'mine', ME)).toEqual({ ok: true });
    expect(test.vault.recordOf('mine')).toMatchObject({ title: 'Old', endedAt: 9 });
    expect((await takeIn(project.id, 'theirs', ME)).ok).toBe(false);
    expect((await takeIn(project.id, 'nowhere', ME)).ok).toBe(false);
  });
});
