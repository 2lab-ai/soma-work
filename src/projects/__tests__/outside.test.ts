/** What a project may find and take in of a person's own tasks (.prd/50 O29): theirs only, at rest, and out again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { live, archive, processes } = vi.hoisted(() => ({
  live: vi.fn(),
  archive: { rows: [] as object[] },
  processes: { tasks: [] as object[], fails: false, there: true, meanwhile: () => {} },
}));
vi.mock('../../conversation/dashboard', () => ({ liveCardOf: live, cardGoesOn: (key: string) => key === 'goes' }));
vi.mock('../../conversation/node-process-routes', () => ({
  getNodeProcessSource: () =>
    processes.there
      ? {
          fresh: async () => {
            processes.meanwhile();
            if (processes.fails) throw new Error('no sample');
            return {};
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
  Object.assign(processes, { tasks: [], fails: false, there: true, meanwhile: () => {} });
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
    expect(await nothingLeftOf('a')).toBe(true);
    expect(await nothingLeftOf('goes')).toBe(false);
    for (const state of [
      undefined,
      { column: 'working', card: {} },
      { column: 'idle', card: { turnBusy: true } },
      { column: 'idle', card: { followups: { items: [{}] } } },
    ]) {
      live.mockReturnValue(state);
      expect(await nothingLeftOf('a')).toBe(false);
    }
    live.mockReturnValue({ column: 'idle', card: {} });
    processes.tasks = [{ sessionKey: 'a', processCount: 1 }];
    expect(await nothingLeftOf('a')).toBe(false);
    expect(await nothingLeftOf('b')).toBe(true);
    // A turn starts while the processes are looked at.
    processes.meanwhile = () => live.mockReturnValue({ column: 'working', card: { turnBusy: true } });
    expect(await nothingLeftOf('b')).toBe(false);
    processes.meanwhile = () => {};
    live.mockReturnValue({ column: 'idle', card: {} });
    processes.fails = true;
    expect(await nothingLeftOf('b')).toBe(false);
    processes.there = false;
    expect(await nothingLeftOf('b')).toBe(false);
  });
});

describe('in and out', () => {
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
