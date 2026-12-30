/** The five groups of a project's tasks, and what its page shows of them. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CardLink } from '../../conversation/card-links';
import { warmLinkMetadata } from '../../link-metadata-fetcher';
import type { ConversationSession } from '../../types';
import { setActiveUserTaskQueue } from '../../user-task-queue/active';
import type { UserTaskEntry } from '../../user-task-queue/ledger';
import { UserTaskQueue } from '../../user-task-queue/user-task-queue';
import {
  boardOfSeen,
  byNumber,
  groupOf,
  type LiveTask,
  projectBoard,
  type TaskGroup,
  type TaskNote,
  waitingInLine,
} from '../board';
import { orderText } from '../chat/words';
import { joinNewCard, keepUnstartedTask, recordProjectTask } from '../task';
import { type Project, type ProjectTaskLink, ProjectVault, setProjectVault } from '../vault';

const OWNER = 'U0BOARDOW';

function live(
  column: LiveTask['column'],
  over: { card?: Partial<LiveTask['card']>; session?: Partial<LiveTask['session']>; key?: string } = {},
): LiveTask {
  return {
    key: over.key ?? 'C0-1.1',
    session: { ...over.session } as LiveTask['session'],
    card: { displayHeadline: '', lastActivity: new Date(0).toISOString(), ...over.card } as LiveTask['card'],
    column,
  };
}
const pr = (state?: ProjectTaskLink['state'], n = 1): ProjectTaskLink => ({
  kind: 'pr',
  url: `https://github.com/acme/a/pull/${n}`,
  label: `#${n}`,
  ...(state ? { state } : {}),
});
const issue: ProjectTaskLink = { kind: 'issue', url: 'https://github.com/acme/a/issues/9', label: '#9', state: 'open' };
const inLine = { userQueue: {} } as Partial<LiveTask['card']>;
const permission = { pendingPermissions: [{}] } as unknown as Partial<LiveTask['card']>;
const failed = { session: { lastTurnError: { text: 'x', at: 1 } } };

describe('groupOf', () => {
  type Row = [what: string, live: LiveTask | undefined, links: ProjectTaskLink[], group: TaskGroup, note?: TaskNote];
  const rows: Row[] = [
    ['no session, nothing linked', undefined, [], 'done'],
    ['no session, a pull request open', undefined, [pr('open')], 'review'],
    ['no session, one merged and one a draft', undefined, [pr('merged'), pr('draft', 2)], 'review'],
    ['no session, all merged or closed', undefined, [pr('merged'), pr('closed', 2)], 'done'],
    ['no session, a pull request whose state is not known', undefined, [pr()], 'done'],
    ['no session, an issue open', undefined, [issue], 'done'],
    ['in the bin, a pull request open', live('waiting', { session: { trashed: true } }), [pr('open')], 'review'],
    ['in the bin', live('working', { session: { trashed: true } }), [], 'done'],

    ['in its owner’s line', live('waiting', { card: inLine }), [], 'running', 'queued'],
    ['in the line, a pull request open', live('waiting', { card: inLine }), [pr('open')], 'running', 'queued'],
    ['sent to the line while it works', live('working', { card: inLine }), [], 'running'],

    ['asks', live('waiting'), [], 'answer', 'question'],
    ['asks, a pull request open', live('waiting'), [pr('open')], 'answer', 'question'],
    ['asks for a permission', live('waiting', { card: permission }), [], 'answer', 'permission'],
    ['asks whether to close', live('idle', { card: { awaitingArchive: true } }), [pr('merged')], 'answer', 'question'],
    ['asks, its last turn failed', live('waiting', failed), [], 'answer', 'question'],

    ['works', live('working'), [], 'running'],
    ['works, a pull request open', live('working'), [pr('open')], 'running'],
    ['works, one merged', live('working'), [pr('merged')], 'running'],
    ['tries again after a failed turn', live('working', failed), [], 'running'],

    ['its last turn failed', live('idle', failed), [], 'answer', 'failed'],
    ['its last turn failed, a pull request open', live('idle', failed), [pr('open')], 'answer', 'failed'],

    ['rests, a pull request open', live('idle'), [pr('open')], 'review'],
    ['rests, a draft', live('idle'), [pr('draft')], 'review'],
    ['rests, one merged and one open', live('idle'), [pr('merged'), pr('open', 2)], 'review'],
    ['rests, all merged', live('idle'), [pr('merged'), pr('closed', 2)], 'done'],
    ['rests, one closed without a merge', live('idle'), [pr('closed')], 'resting'],
    ['rests, an issue open', live('idle'), [issue], 'resting'],
    ['rests', live('idle'), [], 'resting'],
    ['sleeps', live('closed'), [], 'resting'],
    ['sleeps, all merged', live('closed'), [pr('merged')], 'done'],
  ];

  it.each(rows)('%s', (_what, task, links, group, note) => {
    expect(groupOf({ live: task, links })).toEqual(note ? { group, note } : { group });
    expect(groupOf({ live: task, links, archived: true })).toEqual({ group: 'done' });
  });
});

describe('projectBoard', () => {
  let dataDir: string;
  let clock: number;
  let vault: ProjectVault;
  let project: Project;
  let sessions: Map<string, LiveTask>;

  function make(name: string): Project {
    const made = vault.create(OWNER, { name });
    if (!made.ok) throw new Error(made.message);
    return made.project;
  }
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-board-'));
    clock = 1_000;
    vault = new ProjectVault(dataDir, () => clock);
    setProjectVault(vault);
    project = make('Rocket');
    sessions = new Map();
  });
  afterEach(() => {
    setProjectVault(undefined);
    setActiveUserTaskQueue(undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const board = (of = vault.get(project.id) as Project) => projectBoard(of, (taskId) => sessions.get(taskId));

  /** A task of the project with a record of these words, spend and links. */
  function task(
    taskId: string,
    over: { at?: number; costUsd?: number; prs?: Array<{ url: string; status?: string }>; title?: string } = {},
  ): ConversationSession {
    const session = {
      ownerId: OWNER,
      userId: OWNER,
      channelId: 'C0',
      threadTs: taskId,
      taskId,
      lastActivity: new Date(over.at ?? 2_000),
      initialInstruction: `ask ${taskId}`,
      summaryTitle: over.title,
      taskUsage: { costUsd: over.costUsd ?? 0 },
      linkHistory: {
        issues: [],
        prs: (over.prs ?? []).map((link) => ({ ...link, type: 'pr', provider: 'github' })),
        docs: [],
      },
    } as unknown as ConversationSession;
    expect(joinNewCard(session, `C0-${taskId}`, { projectId: project.id, speaker: OWNER })).toBeUndefined();
    recordProjectTask(session, `C0-${taskId}`);
    return session;
  }
  /** What the link cache knows of a pull request. */
  async function cached(url: string, status: string): Promise<void> {
    warmLinkMetadata([{ url, type: 'pr', provider: 'github' }], { fetch: async () => ({ status }) });
    await new Promise((resolve) => setImmediate(resolve));
  }

  it('an empty project', () => {
    expect(board()).toEqual({
      tasks: [],
      counts: { answer: 0, review: 0, running: 0, resting: 0, done: 0 },
      costUsd: 0,
      usage: {
        tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
        prs: 0,
        added: 0,
        removed: 0,
        files: 0,
        pages: 0,
      },
    });
  });

  it('a running task’s tokens and work are its session’s, an ended one’s its record’s; a part of the board sums its part', () => {
    const spent = (n: number) =>
      ({ costUsd: n, inputTokens: n, outputTokens: 2 * n, cacheCreateTokens: 3 * n, cacheReadTokens: 4 * n }) as never;
    recordProjectTask({ ...task('t1'), taskUsage: spent(1) }, 'C0-t1', { ended: true });
    recordProjectTask({ ...task('t2'), taskUsage: spent(10) }, 'C0-t2');
    const layer = { files: [], filesChanged: 1, additions: 7, deletions: 2 };
    const codeChanges = { prs: [], layers: { committed: layer, uncommitted: layer } } as never;
    sessions.set('t2', live('working', { key: 'C0-t2', session: { taskUsage: spent(100), codeChanges } }));
    const all = board();
    expect(all.usage).toMatchObject({
      tokens: { input: 101, output: 202, cacheWrite: 303, cacheRead: 404 },
      added: 14,
      removed: 4,
    });
    const part = boardOfSeen(all, (t) => t.taskId === 't1');
    expect(part.usage).toMatchObject({ tokens: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 }, added: 0 });
  });

  it('the last active first; every task in one group; its cost is the sum of its tasks’', () => {
    task('t1', { at: 2_000, costUsd: 0.5 });
    task('t2', { at: 4_000, costUsd: 1.25 });
    task('t3', { at: 3_000, costUsd: 2 });
    recordProjectTask({ ...task('t4', { at: 1_500, costUsd: 4 }), terminated: true }, 'C0-t4', { ended: true });
    sessions.set('t1', live('working', { key: 'C0-t1', session: { taskUsage: { costUsd: 8 } as never } }));
    sessions.set('t2', live('idle', { key: 'C0-t2', session: { taskUsage: { costUsd: 1.25 } as never } }));
    const { tasks, counts, costUsd } = board();
    expect(tasks.map((t) => t.taskId)).toEqual(['t2', 't3', 't1', 't4']);
    expect(counts).toEqual({ answer: 0, review: 0, running: 1, resting: 1, done: 2 });
    expect(costUsd).toBe(8 + 1.25 + 2 + 4);
    expect(costUsd).toBe(tasks.reduce((sum, t) => sum + t.costUsd, 0));
  });

  it('a live card’s links, cost, headline and last activity win over the record’s', () => {
    task('t1', { costUsd: 1, title: 'Old', prs: [{ url: 'https://github.com/acme/b/pull/1', status: 'open' }] });
    const cardLinks = [
      { kind: 'pr', url: 'https://github.com/acme/b/pull/1', text: '#1', state: 'merged' },
      { kind: 'wiki', url: 'https://wiki.acme.test/1', text: 'Plan' },
      { kind: 'issue', url: 'https://jira.acme.test/browse/ABC-1', text: 'ABC-1', status: 'In Progress' },
    ] as CardLink[];
    sessions.set(
      't1',
      live('idle', {
        key: 'C0-moved',
        card: { displayHeadline: 'New', cardLinks, lastActivity: new Date(9_000).toISOString() },
        session: { taskUsage: { costUsd: 3 } as never },
      }),
    );
    expect(board().tasks[0]).toMatchObject({
      title: 'New',
      request: 'ask t1',
      costUsd: 3,
      group: 'done',
      sessionKey: 'C0-moved',
      lastActivityAt: 9_000,
      links: [
        { kind: 'pr', url: 'https://github.com/acme/b/pull/1', label: '#1', state: 'merged' },
        { kind: 'doc', url: 'https://wiki.acme.test/1', label: 'Plan' },
        { kind: 'issue', url: 'https://jira.acme.test/browse/ABC-1', label: 'ABC-1' },
      ],
    });
  });

  it('a card without a name of its own yet shows the record’s title, else what was asked', () => {
    task('t1', { title: 'Kept title' });
    task('t2');
    for (const id of ['t1', 't2']) {
      sessions.set(id, live('idle', { card: { displayHeadline: 'Untitled', lastActivity: 'not a date' } }));
    }
    expect(
      board()
        .tasks.map((t) => [t.taskId, t.title])
        .sort(),
    ).toEqual([
      ['t1', 'Kept title'],
      ['t2', 'ask t2'],
    ]);
  });

  it('a closed task keeps its last words, its links and when it ended', () => {
    clock = 6_000;
    const session = task('t1', {
      title: 'Coupons',
      prs: [{ url: 'https://github.com/acme/b/pull/2', status: 'open' }],
    });
    recordProjectTask({ ...session, terminated: true }, 'C0-t1', { ended: true, result: 'Opened a pull request' });
    const view = board().tasks[0];
    expect(view).toMatchObject({ title: 'Coupons', result: 'Opened a pull request', group: 'review' });
    expect(view.endedAt).toBeGreaterThan(0);
    expect('sessionKey' in view).toBe(false);
  });

  it('a task whose last turn failed says why, and no other one does', () => {
    const wrong = { lastTurnError: { text: `error_during_execution: ${'x'.repeat(600)}`, at: 1 } };
    for (const id of ['t1', 't2', 't3']) task(id);
    sessions.set('t1', live('idle', { session: wrong }));
    // It asks, or tries again: the page says that instead.
    sessions.set('t2', live('waiting', { session: wrong }));
    sessions.set('t3', live('working', { session: wrong }));
    const byId = Object.fromEntries(board().tasks.map((t) => [t.taskId, t]));
    expect(byId.t1).toMatchObject({ group: 'answer', note: 'failed' });
    expect(byId.t1.error).toBe(wrong.lastTurnError.text.slice(0, 500));
    expect('error' in byId.t2 || 'error' in byId.t3).toBe(false);
  });

  it('what the link cache learnt since is newer than the record, and a merge never goes back', async () => {
    const [open, merged, unknown] = [3, 4, 5].map((n) => `https://github.com/acme/b/pull/${n}`);
    await cached(open, 'merged');
    await cached(merged, 'open');
    await cached(unknown, 'not a state');
    task('t1', { prs: [{ url: open, status: 'open' }] });
    task('t2', { prs: [{ url: merged, status: 'merged' }] });
    task('t3', { prs: [{ url: unknown, status: 'draft' }] });
    const states = board().tasks.map((t) => [t.taskId, t.links[0].state, t.group]);
    expect(states.sort()).toEqual([
      ['t1', 'merged', 'done'],
      ['t2', 'merged', 'done'],
      ['t3', 'draft', 'review'],
    ]);
  });

  it('a record that cannot be read is still a task of the project', () => {
    task('t1');
    const file = path.join(dataDir, 'project-vault', project.id, 'tasks', 't1.json');
    fs.writeFileSync(file, '{');
    fs.rmSync(`${file}.bak`, { force: true });
    setProjectVault(new ProjectVault(dataDir, () => clock));
    expect(board().tasks).toMatchObject([{ taskId: 't1', damaged: true, group: 'done', costUsd: 0 }]);
  });

  describe('a person’s line', () => {
    function line(entries: Array<Partial<UserTaskEntry> & { projectId?: string }>) {
      const queue = new UserTaskQueue({
        store: {
          load: () => ({
            version: 1,
            entries: entries.map(({ projectId, ...entry }, i) => ({
              id: `e${i}`,
              userId: OWNER,
              kind: 'request',
              sessionKey: `C0-2.${i}`,
              channel: 'C0',
              threadTs: `2.${i}`,
              preview: `line ${i}`,
              enqueuedAt: 5_000 + i,
              state: 'waiting',
              message: { user: OWNER, channel: 'C0', ts: `2.${i}`, text: 'x', ...(projectId ? { projectId } : {}) },
              ...entry,
            })) as UserTaskEntry[],
          }),
          save: () => undefined,
        },
        limitFor: () => 1,
        runningTasks: () => [],
        start: () => undefined,
        interrupt: () => 'stopped',
      });
      setActiveUserTaskQueue({ queue, limits: {} as never, release: () => undefined });
    }

    it('a new task that waits in it is shown once, whoever’s it is, and only this project’s', () => {
      task('t1', { costUsd: 1 });
      line([
        { projectId: project.id },
        { projectId: make('Other').id },
        {},
        { projectId: project.id, userId: 'U0BOARDOT' },
        { projectId: project.id, message: undefined },
        // Its record is there already: the row is that task, which waits.
        { projectId: project.id, sessionKey: 'C0-t1', threadTs: 't1' },
      ]);
      const { tasks, counts, costUsd } = board();
      expect(tasks.map((task) => task.taskId)).toEqual(['line:e3', 'line:e0', 't1']);
      expect(tasks[0]).toMatchObject({ ownerId: 'U0BOARDOT' });
      expect(tasks[1]).toEqual({
        taskId: 'line:e0',
        channelId: 'C0',
        ownerId: OWNER,
        thread: 'C0-2.0',
        // What the page's own 시작 중 row of the same task is known by.
        threadKey: 'C0-2.0',
        title: 'line 0',
        request: 'line 0',
        result: '',
        links: [],
        costUsd: 0,
        joinedAt: 5_000,
        lastActivityAt: 5_000,
        group: 'running',
        note: 'queued',
      });
      expect(counts).toMatchObject({ running: 3, done: 0 });
      expect(costUsd).toBe(1);
    });

    it('one the project’s chat started has its title there, and what the person said', () => {
      line([
        {
          projectId: project.id,
          message: {
            projectId: project.id,
            taskTitle: 'Paint it',
            text: orderText('the rocket needs paint', 'Blue.', 'ko'),
          },
        },
      ]);
      expect(board().tasks[0]).toMatchObject({ title: 'Paint it', request: 'the rocket needs paint' });
    });

    it('a message to a task of it waits there too, from someone who may instruct it', () => {
      task('t1');
      line([{ userId: 'U0BOARDOT', sessionKey: 'C0-t1', threadTs: 't1' }]);
      expect(waitingInLine(project)).toEqual([]);
      vault.allow(project.id, { userId: 'U0BOARDOT', by: OWNER }, 't1');
      expect(waitingInLine(project).map((entry) => entry.id)).toEqual(['e0']);
      expect(board().tasks.map((shown) => shown.taskId)).toEqual(['t1']);
    });

    it('in an archived project nothing runs: all of it is done', () => {
      task('t1');
      task('t2', { prs: [{ url: 'https://github.com/acme/b/pull/6', status: 'open' }] });
      sessions.set('t1', live('waiting'));
      line([{ projectId: project.id }]);
      vault.setArchived(project.id, true);
      const { tasks, counts } = board();
      expect(tasks).toHaveLength(3);
      expect(counts).toEqual({ answer: 0, review: 0, running: 0, resting: 0, done: 3 });
      expect(tasks.some((t) => 'note' in t)).toBe(false);
    });

    it('what is written to a closed task waits as that task, not beside it', () => {
      const session = task('t1', { title: 'Coupons' });
      recordProjectTask({ ...session, terminated: true }, 'C0-t1', { ended: true, result: 'Listed them' });
      line([{ sessionKey: 'C0-t1', threadTs: 't1' }]);
      const { tasks, counts } = board();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ taskId: 't1', group: 'running', note: 'queued', threadKey: 'C0-t1' });
      expect(counts).toEqual({ answer: 0, review: 0, running: 1, resting: 0, done: 0 });
    });

    it('a request refused as the same work and sent on all the same waits as one task', () => {
      const message = { user: OWNER, channel: 'C0', ts: '7.7', text: 'Fix it', projectId: project.id };
      const at = { sessionKey: 'C0-7.7', channel: 'C0', threadTs: '7.7', userId: OWNER };
      keepUnstartedTask({ ...at, message, why: 'same-work' });
      expect(board().tasks).toMatchObject([{ group: 'done', result: expect.stringContaining('같은 작업') }]);
      line([{ projectId: project.id, sessionKey: 'C0-7.7', threadTs: '7.7' }]);
      expect(board().tasks).toMatchObject([{ group: 'running', note: 'queued' }]);
    });
  });

  describe('a thread is one task, however often a card was started in it', () => {
    /** The card of `taskId` closed, and another one started in its thread. */
    function again(taskId: string, next: string, over: Partial<ConversationSession> = {}): void {
      const before = task(taskId, {
        at: 2_000,
        costUsd: 1,
        title: 'Coupons',
        prs: [{ url: 'https://github.com/acme/b/pull/8', status: 'open' }],
      });
      recordProjectTask({ ...before, terminated: true }, `C0-${taskId}`, { ended: true, result: 'Listed them' });
      clock += 1_000;
      const after = {
        ...before,
        taskId: next,
        summaryTitle: undefined,
        initialInstruction: 'And the expired ones',
        linkHistory: undefined,
        taskUsage: { costUsd: 2 },
        lastActivity: new Date(4_000),
        ...over,
      } as ConversationSession;
      const refused = joinNewCard(after, `C0-${taskId}`, {
        speaker: after.ownerId as string,
        request: 'And the expired ones',
      });
      expect(refused).toBeUndefined();
      recordProjectTask(after, `C0-${taskId}`);
    }

    it('its card that waits in line is one row, with what the thread did before', () => {
      again('t1', 't2');
      sessions.set(
        't2',
        live('waiting', { key: 'C0-t1', card: inLine, session: { taskUsage: { costUsd: 2 } as never } }),
      );
      const { tasks, counts, costUsd } = board();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        taskId: 't2',
        // What the first card saved in the memory names that one.
        earlier: ['t1'],
        group: 'running',
        note: 'queued',
        title: 'Coupons',
        request: 'ask t1',
        result: 'Listed them',
        joinedAt: 1_000,
        links: [{ url: 'https://github.com/acme/b/pull/8' }],
      });
      expect(counts).toEqual({ answer: 0, review: 0, running: 1, resting: 0, done: 0 });
      // Both conversations were paid for.
      expect(costUsd).toBe(3);
    });

    it('closed again it is still one, and an open pull request of either card keeps it in review', () => {
      again('t1', 't2');
      recordProjectTask({ taskId: 't2', channelId: 'C0', terminated: true } as never, 'C0-t1', { ended: true });
      expect(board().tasks).toMatchObject([{ taskId: 't2', group: 'review', earlier: ['t1'] }]);
      expect([...byNumber(board()).entries()].map(([id, { taskId }]) => [id, taskId])).toEqual([
        // An order to a task that had no number yet knows the thread alone.
        ['C0-t1', 't2'],
        ['t2', 't2'],
        ['t1', 't2'],
      ]);
    });

    it('a thread with tasks of two people names neither', () => {
      const row = (taskId: string, ownerId: string) => ({ taskId, ownerId, thread: 'C0-1' });
      const named = byNumber({ tasks: [row('a', 'U1'), row('b', 'U2'), row('c', 'U1')] as never });
      expect([...named.keys()]).toEqual(['a', 'b', 'c']);
    });

    it('the card that runs is the row, also when it is the older one brought back', () => {
      again('t1', 't2');
      recordProjectTask({ taskId: 't2', channelId: 'C0', terminated: true } as never, 'C0-t1', { ended: true });
      sessions.set('t1', live('working', { key: 'C0-t1' }));
      expect(board().tasks).toMatchObject([{ taskId: 't1', group: 'running', sessionKey: 'C0-t1' }]);
    });

    it('another person’s card in it is a task of theirs', () => {
      vault.allow(project.id, { userId: 'U0BOARDOT', by: OWNER });
      project = vault.get(project.id) as Project;
      again('t1', 't2', { ownerId: 'U0BOARDOT', userId: 'U0BOARDOT' });
      expect(board().tasks.map((t) => [t.taskId, t.ownerId])).toEqual([
        ['t2', 'U0BOARDOT'],
        ['t1', OWNER],
      ]);
    });
  });
});
