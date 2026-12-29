/** Archiving and deleting: the project is closed first, then everything of it that runs or waits is stopped. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { projectDir, projectFile } from '@soma/process-shared/projects/memory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConversationSession } from '../../types';
import { setActiveUserTaskQueue } from '../../user-task-queue/active';
import type { UserTaskEntry } from '../../user-task-queue/ledger';
import { type RunningTask, UserTaskQueue } from '../../user-task-queue/user-task-queue';
import { waitingInLine } from '../board';
import { archiveProject, deleteProject, sessionKeyOfTask, setTaskSessions } from '../lifecycle';
import { joinNewCard, keepUnstartedTask } from '../task';
import { projectTurnOf } from '../turn';
import { type Project, ProjectVault, setProjectVault } from '../vault';

const OWNER = 'U0LIFEOWN';

let dataDir: string;
let vault: ProjectVault;
let project: Project;
/** The live sessions: task id → registry key. */
let live: Map<string, string>;
/** What was stopped, in order, and what the project's tasks were told at that moment. */
let halted: string[];
let whenHalted: Array<string | undefined>;

function make(name: string): Project {
  const made = vault.create(OWNER, { name });
  if (!made.ok) throw new Error(made.message);
  return made.project;
}
function start(taskId: string, projectId = project.id): ConversationSession {
  const session = { ownerId: OWNER, userId: OWNER, channelId: 'C0', threadTs: taskId, taskId } as ConversationSession;
  expect(joinNewCard(session, `C0-${taskId}`, { projectId, speaker: OWNER })).toBeUndefined();
  live.set(taskId, `C0-${taskId}`);
  return session;
}
/** What the turn of a task is told now. */
function refusalOf(taskId: string): string | undefined {
  const turn = projectTurnOf({ taskId, ownerId: OWNER } as ConversationSession, OWNER);
  return turn && 'refused' in turn ? turn.refused : undefined;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-lifecycle-'));
  vault = new ProjectVault(dataDir);
  setProjectVault(vault);
  project = make('Rocket');
  live = new Map();
  halted = [];
  whenHalted = [];
  setTaskSessions({
    keyOf: (taskId) => live.get(taskId),
    halt: (key) => {
      halted.push(key);
      whenHalted.push(refusalOf(key.slice(3)));
    },
  });
});
afterEach(() => {
  setTaskSessions(undefined);
  setProjectVault(undefined);
  setActiveUserTaskQueue(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A person's real line of one place, taken: what is sent next waits. */
function line(waiting: Array<{ key: string; projectId?: string; userId?: string }>) {
  const running: RunningTask = { sessionKey: 'C0-busy', channel: 'C0', threadTs: '0.1', title: 'busy', startedAt: 1 };
  const events: string[] = [];
  const started: UserTaskEntry[] = [];
  let seq = 0;
  const queue = new UserTaskQueue({
    store: { load: () => undefined, save: () => undefined },
    limitFor: () => 1,
    runningTasks: () => [running],
    start: (entry) => {
      started.push(entry);
    },
    interrupt: () => 'stopped',
    notify: {
      queued: () => undefined,
      started: () => undefined,
      deferred: () => undefined,
      cancelled: (entry, reason) => {
        events.push(`${entry.sessionKey} ${reason} (${refusalOf('t1') ?? 'open'})`);
      },
    },
    notStarted: keepUnstartedTask,
    now: () => 1_000 + seq,
    newId: () => `e${++seq}`,
  });
  for (const { key, projectId, userId = OWNER } of waiting) {
    const text = `work of ${key}`;
    const message = { user: userId, channel: 'C0', ts: key, text, ...(projectId ? { projectId } : {}) };
    const gate = { userId, sessionKey: key, channel: 'C0', threadTs: key, text, message };
    expect(queue.gate({ ...gate, continuation: 'none', admitted: false }).action).toBe('queued');
  }
  setActiveUserTaskQueue({ queue, limits: {} as never, release: () => undefined });
  return { queue, events, started, left: () => queue.snapshot().entries.map((entry) => entry.sessionKey) };
}

describe('archiveProject', () => {
  it('closes the project before it stops its tasks, and stops no other’s', () => {
    start('t1');
    start('t2');
    live.set('t9', 'C0-t9');
    start('t3', make('Other').id);
    const { result, notStopped } = archiveProject(project.id);
    expect(result).toMatchObject({ ok: true, project: { status: 'archived' } });
    expect(notStopped).toBe(0);
    expect([...halted].sort()).toEqual(['C0-t1', 'C0-t2']);
    expect(whenHalted).toEqual(['archived', 'archived']);
  });

  it('a task that does not stop is counted, and the rest still stop', () => {
    for (const id of ['t1', 't2', 't3', 't4']) start(id);
    setTaskSessions({
      keyOf: (taskId) => {
        if (taskId === 't2') throw new Error('no registry');
        return live.get(taskId);
      },
      halt: (key) => {
        halted.push(key);
        if (key === 'C0-t1') throw new Error('it goes on');
      },
    });
    expect(archiveProject(project.id)).toMatchObject({ result: { ok: true }, notStopped: 2 });
    expect([...halted].sort()).toEqual(['C0-t1', 'C0-t3', 'C0-t4']);
    expect(vault.get(project.id)?.status).toBe('archived');
  });

  it('a task without a live session has nothing to stop, nor a host without sessions', () => {
    start('t1');
    live.clear();
    expect(sessionKeyOfTask('t1')).toBeUndefined();
    expect(archiveProject(project.id).notStopped).toBe(0);
    setTaskSessions(undefined);
    expect(archiveProject(project.id)).toMatchObject({ result: { ok: true }, notStopped: 0 });
    expect(halted).toEqual([]);
  });

  it('its new tasks that wait in a person’s line leave it, before a stopped task gives its place away', () => {
    start('t1');
    const other = make('Other');
    const h = line([
      { key: '1.1', projectId: project.id },
      { key: '1.2' },
      { key: '1.3', projectId: other.id },
      { key: '1.4', projectId: project.id },
      { key: '1.5', projectId: project.id, userId: 'U0LIFEOTH' },
    ]);
    setTaskSessions({ keyOf: (id) => live.get(id), halt: () => h.events.push('halt') });
    expect(archiveProject(project.id).notStopped).toBe(0);
    expect(h.events).toEqual(['1.1 closed (archived)', '1.4 closed (archived)', '1.5 closed (archived)', 'halt']);
    expect(h.left()).toEqual(['1.2', '1.3']);
    expect(h.started).toEqual([]);
    const back = vault.setArchived(project.id, false);
    expect(back.ok && waitingInLine(back.project)).toEqual([]);
    // They stay in the project with the reason, and so do their threads: what is written there is no ordinary task.
    const kept = vault.tasks(project.id).filter((task) => task.taskId !== 't1');
    expect(kept.map((task) => [task.sessionKey, task.request]).sort()).toEqual([
      ['1.1', 'work of 1.1'],
      ['1.4', 'work of 1.4'],
      ['1.5', 'work of 1.5'],
    ]);
    for (const task of kept)
      expect(task).toMatchObject({ endedAt: expect.any(Number), result: expect.stringContaining('보관') });
    expect(['1.1', '1.2', '1.4'].map((key) => vault.projectOfThread(key)?.id)).toEqual([
      project.id,
      undefined,
      project.id,
    ]);
  });

  it('a message to a closed task that waits in the line leaves it too, and does not start once the project is back', () => {
    start('t1');
    start('t3', make('Other').id);
    live.clear();
    const h = line([{ key: 'C0-t1' }, { key: 'C0-t3' }]);
    archiveProject(project.id);
    expect(h.left()).toEqual(['C0-t3']);
    vault.setArchived(project.id, false);
    expect(h.started).toEqual([]);
  });

  it('a project that cannot be closed stops nothing', () => {
    start('t1');
    fs.mkdirSync(path.join(projectDir(dataDir, project.id), 'project.json.bak'));
    expect(() => archiveProject(project.id)).toThrow();
    expect(halted).toEqual([]);
    expect(refusalOf('t1')).toBeUndefined();
    expect(archiveProject('p-0000000000000000')).toMatchObject({ result: { ok: false }, notStopped: 0 });
  });

  it('back from the archive: nothing starts by itself, and its tasks may go on', () => {
    start('t1');
    archiveProject(project.id);
    halted.length = 0;
    expect(vault.setArchived(project.id, false)).toMatchObject({ ok: true });
    expect(halted).toEqual([]);
    expect(refusalOf('t1')).toBeUndefined();
  });
});

describe('deleteProject', () => {
  it('its tasks are stopped once it is deleted, and stay a deleted project’s', () => {
    start('t1');
    const h = line([{ key: '1.1', projectId: project.id }, { key: '1.2' }]);
    expect(deleteProject(project.id)).toEqual({ deleted: true, notStopped: 0 });
    expect(halted).toEqual(['C0-t1']);
    expect(whenHalted).toEqual(['deleted']);
    expect(h.left()).toEqual(['1.2']);
    expect(vault.get(project.id)).toBeUndefined();
    expect(vault.projectOfThread('1.1')).toBeUndefined();
    expect(deleteProject(project.id)).toEqual({ deleted: false, notStopped: 0 });
    expect(deleteProject('__proto__')).toEqual({ deleted: false, notStopped: 0 });
    expect(halted).toEqual(['C0-t1']);
  });

  it('a message to a closed task of it that waits in the line leaves it: it would start as an ordinary task', () => {
    start('t1');
    live.delete('t1');
    const h = line([{ key: 'C0-t1' }, { key: '1.2' }]);
    expect(deleteProject(project.id)).toEqual({ deleted: true, notStopped: 0 });
    expect(h.left()).toEqual(['1.2']);
    expect(h.started).toEqual([]);
  });

  it('a message that waits for a damaged project’s task holds up no other project', () => {
    const torn = make('Torn');
    start('t1');
    start('t9', torn.id);
    live.clear();
    fs.writeFileSync(projectFile(dataDir, torn.id), '{}');
    vault = new ProjectVault(dataDir);
    setProjectVault(vault);
    const h = line([{ key: 'C0-t9' }, { key: 'C0-t1' }]);
    expect(archiveProject(project.id)).toMatchObject({ result: { ok: true }, notStopped: 0 });
    expect(h.left()).toEqual(['C0-t9']);
  });

  it('an archived one can be deleted, and a task that does not stop is counted', () => {
    start('t1');
    vault.setArchived(project.id, true);
    setTaskSessions({
      keyOf: (taskId) => live.get(taskId),
      halt: () => {
        throw new Error('it goes on');
      },
    });
    expect(deleteProject(project.id)).toEqual({ deleted: true, notStopped: 1 });
  });

  it('not all of its files could be cleared: it says so, and its tasks are stopped all the same', () => {
    start('t1');
    // A record's backup that is a folder with something in it: the record cannot be emptied.
    const backup = path.join(projectDir(dataDir, project.id), 'tasks', 't1.json.bak');
    fs.rmSync(backup, { force: true });
    fs.mkdirSync(path.join(backup, 'x'), { recursive: true });
    expect(() => deleteProject(project.id)).toThrow();
    expect(halted).toEqual(['C0-t1']);
    expect(refusalOf('t1')).toBe('deleted');
  });
});
