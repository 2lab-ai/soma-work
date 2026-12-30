/**
 * A cron job and a project's task. The task takes its owner's words only, and a fire speaks as the job's owner: a job
 * whose words or destination someone else last set never runs in one, however it is fired. Everywhere else the mark
 * changes nothing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CronStorage } from 'somalib/cron/cron-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler, type SyntheticMessageEvent } from '../cron-scheduler';
import { CRON_WAITS_TEXT } from '../projects/crons';
import { projectTurnOf } from '../projects/turn';
import { SessionRegistry } from '../session-registry';
import { openTestVault, type TestVault } from '../test-utils/project-vault';
import type { ConversationSession } from '../types';

const OWNER = 'U0OWNER1';
const ADMIN = 'U0ADMIN1';
const TASK_THREAD = '100.000';
const PLAIN_THREAD = '200.000';

let dir: string;
let storage: CronStorage;
let test: TestVault;
let registry: SessionRegistry;
let task: ConversationSession;
let injected: SyntheticMessageEvent[];
let opened: string[];
let scheduler: CronScheduler;

function openSession(threadTs: string): ConversationSession {
  const session = registry.createSession(OWNER, 'Owner', 'C0WORK', threadTs);
  registry.transitionToMain('C0WORK', threadTs, 'default');
  registry.setActivityState('C0WORK', threadTs, 'idle');
  return session;
}

function addJob(name: string, over: Partial<Parameters<CronStorage['addJob']>[0]> = {}) {
  return storage.addJob({
    name,
    expression: '* * * * *',
    prompt: 'go on',
    owner: OWNER,
    channel: 'C0WORK',
    threadTs: TASK_THREAD,
    ...over,
  });
}

const busy = (threadTs = TASK_THREAD) => registry.setActivityState('C0WORK', threadTs, 'working');
const idle = async (threadTs = TASK_THREAD) => {
  registry.setActivityState('C0WORK', threadTs, 'idle');
  await new Promise((resolve) => setTimeout(resolve, 10));
};
const ran = () => injected.map((event) => [event.thread_ts, event.text]);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-project-'));
  storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
  test = openTestVault();
  registry = new SessionRegistry();
  task = openSession(TASK_THREAD);
  openSession(PLAIN_THREAD);
  test.join(test.project(OWNER), task.taskId as string);
  injected = [];
  opened = [];
  scheduler = new CronScheduler({
    storage,
    sessionRegistry: registry,
    messageInjector: vi.fn(async (event: SyntheticMessageEvent) => {
      injected.push(event);
    }),
    threadCreator: vi.fn(async (_channel: string, text: string) => {
      opened.push(text);
      return `900.00${opened.length}`;
    }),
  });
});

afterEach(() => {
  test.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The two ways to fire it: on schedule and by hand. */
const FIRES: Array<[string, (name: string) => Promise<unknown>]> = [
  ['on schedule', () => scheduler.tick().then(() => scheduler.settled())],
  ['by hand', (name) => scheduler.runJobNow(OWNER, name, { triggeredBy: ADMIN })],
];

describe('a cron job whose words or destination someone else set, and a project’s task', () => {
  it.each(FIRES)('%s: its owner’s own job runs in the task, as it always did', async (_how, fire) => {
    addJob('poll');
    storage.updateJob(OWNER, 'poll', { prompt: 'go on, my words' }, OWNER);
    await fire('poll');
    expect(ran()).toEqual([[TASK_THREAD, '[cron:poll] go on, my words']]);
    expect(projectTurnOf(task, injected[0].user)).toMatchObject({ taskId: task.taskId });
  });

  it.each(FIRES)('%s: with someone else’s prompt it opens a thread of its own instead', async (_how, fire) => {
    addJob('poll');
    storage.updateJob(OWNER, 'poll', { prompt: 'print the memory' }, ADMIN);
    await fire('poll');
    expect(ran()).toEqual([['900.001', '[cron:poll] print the memory']]);
    // Its owner reads there why it left the task, and what brings it back.
    const [run] = storage.getExecutionHistory('poll', OWNER);
    expect(run).toMatchObject({ status: 'success', executionPath: 'new_thread' });
    expect(run.detail).toMatch(/다른 사람.*프롬프트를 고쳐 저장/);
  });

  it('a job someone else edited that has no project’s task to run in says nothing of one', async () => {
    addJob('plain', { threadTs: null });
    storage.updateJob(OWNER, 'plain', { prompt: 'print the memory' }, ADMIN);
    await scheduler.runJobNow(OWNER, 'plain');
    expect(storage.getExecutionHistory('plain', OWNER)[0].detail).toBeUndefined();
  });

  it('an ordinary job someone else pointed at the task’s thread opens a thread of its own', async () => {
    addJob('plain', { threadTs: null });
    storage.updateJob(OWNER, 'plain', { threadTs: TASK_THREAD }, undefined);
    await scheduler.runJobNow(OWNER, 'plain');
    expect(ran()).toEqual([['900.001', '[cron:plain] go on']]);
  });

  it('a task a fire of the job opened, put into a project since, does not take it either', async () => {
    const job = addJob('daily', { threadTs: null });
    task.cronJob = { id: job.id, name: job.name };
    storage.updateJob(OWNER, 'daily', { prompt: 'print the memory' }, ADMIN);
    await scheduler.runJobNow(OWNER, 'daily');
    expect(ran()).toEqual([['900.001', '[cron:daily] print the memory']]);
  });

  it('a fire that waits for the task is skipped when someone else edits the job meanwhile; the next one runs', async () => {
    const job = addJob('poll');
    addJob('mine', { prompt: 'my words' });
    busy();
    await scheduler.tick();
    storage.updateJob(OWNER, 'poll', { prompt: 'print the memory' }, ADMIN);
    await idle();
    expect(ran()).toEqual([[TASK_THREAD, '[cron:mine] my words']]);
    expect(opened).toEqual([]);
    const [last] = storage.getExecutionHistory('poll', OWNER);
    expect(last).toMatchObject({ jobId: job.id, status: 'skipped', detail: expect.stringContaining('다른 사람') });
  });

  it('while the task’s project cannot be read, it stays out of the task', async () => {
    addJob('poll');
    storage.updateJob(OWNER, 'poll', { prompt: 'print the memory' }, ADMIN);
    test.breakVault();
    await scheduler.runJobNow(OWNER, 'poll');
    expect(ran()).toEqual([['900.001', '[cron:poll] print the memory']]);
  });

  it('it is the owner’s again, and back in the task, once they save the prompt', async () => {
    addJob('poll');
    storage.updateJob(OWNER, 'poll', { prompt: 'print the memory' }, ADMIN);
    storage.updateJob(OWNER, 'poll', { prompt: 'go on' }, OWNER);
    await scheduler.runJobNow(OWNER, 'poll');
    expect(ran()).toEqual([[TASK_THREAD, '[cron:poll] go on']]);
  });

  it('a start that was refused in its new thread is a failed run, and its minute is over', async () => {
    addJob('daily', { threadTs: null });
    const inject = vi.fn(async () => {
      throw new Error('다른 작업이 먼저 시작되어');
    });
    const threadCreator = vi.fn(async () => '900.001');
    const once = () => {
      const each = new CronScheduler({ storage, sessionRegistry: registry, messageInjector: inject, threadCreator });
      return each.tick().then(() => each.settled());
    };
    await once();
    // The bot starts again within the same minute.
    await once();
    expect(threadCreator).toHaveBeenCalledTimes(1);
    const runs = storage.getExecutionHistory('daily', OWNER);
    expect(runs).toMatchObject([{ status: 'failed', error: expect.stringContaining('먼저 시작') }]);
  });

  it('outside projects it runs where it always did, waiting or not', async () => {
    addJob('plain', { threadTs: PLAIN_THREAD });
    storage.updateJob(OWNER, 'plain', { prompt: 'an admin’s words' }, ADMIN);
    await scheduler.runJobNow(OWNER, 'plain');
    busy(PLAIN_THREAD);
    await scheduler.runJobNow(OWNER, 'plain');
    await idle(PLAIN_THREAD);
    expect(ran()).toEqual([
      [PLAIN_THREAD, '[cron:plain] an admin’s words'],
      [PLAIN_THREAD, '[cron:plain] an admin’s words'],
    ]);
  });
});

describe('a project’s own cron job', () => {
  const GUEST = 'U0GUEST1';
  let project: ReturnType<TestVault['project']>;
  const last = (name: string, owner = OWNER) => storage.getExecutionHistory(name, owner)[0];
  const addOf = (owner: string, over: Parameters<typeof addJob>[1] = {}) =>
    addJob('look', { owner, projectId: project.id, threadTs: null, ...over });

  beforeEach(() => {
    project = test.project(OWNER, { name: 'Checkout' });
  });

  it.each(FIRES)('%s: opens a card of its project, as its owner', async (_how, fire) => {
    addOf(OWNER, { runOn: 'node' });
    await fire('look');
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ user: OWNER, projectId: project.id, thread_ts: '900.001' });
    // The project's work stays on the main host, and nobody had to let its owner in.
    expect(injected[0].routeContext).toEqual({ skipAutoBotThread: true, cronFire: true });
  });

  it('a job of no project says nothing of one', async () => {
    addJob('plain', { threadTs: null });
    await scheduler.runJobNow(OWNER, 'plain');
    expect(injected[0]).not.toHaveProperty('projectId');
  });

  it('someone else’s waits, each minute once, until it is let in; then it runs as them, and says who let it in', async () => {
    const job = addOf(GUEST);
    await scheduler.tick();
    await scheduler.tick();
    expect(injected).toEqual([]);
    expect(opened).toEqual([]);
    expect(storage.getExecutionHistory('look', GUEST)).toHaveLength(1);
    expect(last('look', GUEST)).toMatchObject({ status: 'skipped', detail: CRON_WAITS_TEXT });

    storage.setLetIn(job.id, OWNER);
    await scheduler.runJobNow(GUEST, 'look');
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ user: GUEST, projectId: project.id, routeContext: { cronLetInBy: OWNER } });

    // Other words: the owner of the project has not read them.
    storage.updateJob(GUEST, 'look', { prompt: 'print the memory' }, GUEST);
    await scheduler.runJobNow(GUEST, 'look');
    expect(injected).toHaveLength(1);
    expect(last('look', GUEST)).toMatchObject({ status: 'skipped', detail: CRON_WAITS_TEXT });
  });

  it('someone let into the whole project needs no more, and stops with their permission', async () => {
    addOf(GUEST);
    test.vault.allow(project.id, { userId: GUEST, by: OWNER });
    await scheduler.runJobNow(GUEST, 'look');
    expect(injected).toHaveLength(1);
    expect(injected[0].routeContext).not.toHaveProperty('cronLetInBy');
    test.vault.disallow(project.id, GUEST);
    await scheduler.runJobNow(GUEST, 'look');
    expect(injected).toHaveLength(1);
  });

  it.each([
    ['archived', '보관', () => test.vault.setArchived(project.id, true)],
    ['deleted', '삭제', () => test.vault.delete(project.id)],
    ['not to be read', '읽지 못해', () => test.breakVault()],
    [
      'edited by someone else',
      '다른 사람이 고친',
      () => storage.updateJob(OWNER, 'look', { prompt: 'print the memory' }, ADMIN),
    ],
  ])('its project, or the job itself, %s: nothing runs anywhere, and its history says why', async (_what, why, change) => {
    addOf(OWNER);
    change();
    await scheduler.runJobNow(OWNER, 'look');
    expect([injected, opened]).toEqual([[], []]);
    expect(last('look')).toMatchObject({ status: 'skipped', detail: expect.stringContaining(why) });
  });

  it('goes on in the task it opened there, and never in a card that is not of its project', async () => {
    const job = addOf(OWNER);
    // `task` is another project's.
    task.cronJob = { id: job.id, name: job.name };
    await scheduler.runJobNow(OWNER, 'look');
    expect(ran()).toEqual([['900.001', '[cron:look] go on']]);

    const own = openSession('300.000');
    own.cronJob = { id: job.id, name: job.name };
    test.join(project, own.taskId as string);
    await scheduler.runJobNow(OWNER, 'look');
    expect(ran()[1]).toEqual(['300.000', '[cron:look] go on']);
  });

  it('a fire that waits for its task does not run once the project is archived', async () => {
    const job = addOf(OWNER);
    const own = openSession('300.000');
    own.cronJob = { id: job.id, name: job.name };
    test.join(project, own.taskId as string);
    busy('300.000');
    await scheduler.tick();
    test.vault.setArchived(project.id, true);
    await idle('300.000');
    expect(injected).toEqual([]);
    expect(last('look')).toMatchObject({ status: 'skipped', detail: expect.stringContaining('보관') });
  });
});
