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
