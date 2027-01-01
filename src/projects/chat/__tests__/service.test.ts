/**
 * A project's chat at work, over a real vault: the tools, the limits, the news of tasks, and a bot that dies. The model
 * is a script that calls the chat's own tools; what the real one decides is measured apart (.prd/50 S1–S6). Slack is a
 * list of tasks. A bot that was killed is a second one opened on the same folder, with nothing of the first.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { registerDisplayCatalog, runWithDisplayLang } from '@soma/common/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveUserTaskQueue } from '../../../user-task-queue/active';
import { UserTaskQueue } from '../../../user-task-queue/user-task-queue';
import type { ProjectTaskView } from '../../board';
import { type Project, ProjectVault, setProjectVault } from '../../vault';
import { NEW_TASKS_PER_TURN, ORDER_LOST_MS } from '../orders';
import type { ChatHost, OrderSent, TaskWait } from '../port';
import { LOOK_AGAIN_MS, NEWS_QUIET_MS, ProjectChats, REMIND_AFTER_MS } from '../service';
import type { ChatOrder, ChatPost } from '../store';
import { OWN_ORDERS_MAX } from '../tools';
import { NOTHING_NEW } from '../words';

const channels = vi.hoisted(() => new Map<string, { isPrivate: boolean }>());
vi.mock('../../../channel-registry', async (original) => ({
  ...(await original<object>()),
  getChannel: (id: string) => channels.get(id),
}));

const OWNER = 'U0OWNER';
const GUEST = 'U0GUEST';
const OPEN = 'C0OPEN';
const CLOSED = 'C0CLOSED';

type Think = Parameters<ChatHost['think']>[0];
interface Model {
  /** What it reads: the whole prompt of the turn. */
  read: string;
  /** Calls one of the chat's tools; the answer as the model gets it. */
  call(tool: string, args?: object): Promise<any>;
  signal: AbortSignal;
  write(text: string): void;
}
type Script = (model: Model) => Promise<string> | string;
/** The model gave no answer. */
const FAILS = 'FAILS';

let dataDir: string;
let project: Project;
let vault: ProjectVault;
let chats: ProjectChats;
/** What outlives the bot: Slack's threads and the tasks in them. */
let slack: Map<string, ProjectTaskView>;
/** The language people here read. */
/** What each person chose to read; nothing: they never chose. */
let reads: Record<string, 'ko' | 'en' | undefined>;
let arrived: { order: ChatOrder; files: string[] }[];
let waits: Map<string, TaskWait>;
let goingOn: Set<string>;
let answers: Map<string, string>;
let said: Map<string, { at: number; by: string; text: string }[]>;
let turns: Think[];
let script: Script;
let onSend: (order: ChatOrder) => OrderSent | undefined;
/** The channel a new task of the person goes to. */
let placeOf: (userId: string) => string;
let startTask: (() => Promise<OrderSent>) | undefined;
let findOrder: (() => Promise<undefined>) | undefined;
let changed: () => void;
let reopen: ChatHost['reopen'];
/** What the project's owner said to a post that waits for them, and which ones they were asked of. */
let leave: Map<string, { by: string } | 'refused'>;
let asked: Set<string>;
/** What people were told in Slack, and what Slack does with it. */
let reminded: { userId: string; waits: object[] }[];
let remind: () => Promise<void>;
/** What else a task waits with, behind `waits`. */
let more: Map<string, TaskWait[]>;
/** Somebody who may not see the project any more. */
let removed: string | undefined;

const task = (taskId: string, over: Partial<ProjectTaskView> = {}): ProjectTaskView => ({
  taskId,
  title: `Task ${taskId}`,
  request: `do ${taskId}`,
  result: '',
  links: [],
  costUsd: 0,
  joinedAt: 0,
  lastActivityAt: 0,
  group: 'resting',
  channelId: OPEN,
  ownerId: OWNER,
  sessionKey: `work:${over.channelId ?? OPEN}:${taskId}`,
  thread: `work:${over.channelId ?? OPEN}:${taskId}`,
  ...over,
});
const put = (taskId: string, over: Partial<ProjectTaskView> = {}) => {
  slack.set(taskId, task(taskId, over));
  vault.join(project.id, {
    taskId,
    sessionKey: `work:${over.channelId ?? OPEN}:${taskId}`,
    channelId: over.channelId ?? OPEN,
    ownerId: over.ownerId ?? OWNER,
    title: `Task ${taskId}`,
    request: '',
    result: '',
    lastActivityAt: 0,
    costUsd: 0,
    links: [],
  });
};

function bot(): ProjectChats {
  const host: ChatHost = {
    board: () => ({ tasks: [...slack.values()], counts: {} as never, costUsd: 0, usage: {} as never }),
    goesOn: (taskId) => goingOn.has(taskId),
    waitsFor: (taskId) => waits.get(taskId),
    waitsOf: (taskId) => [...(waits.has(taskId) ? [waits.get(taskId) as TaskWait] : []), ...(more.get(taskId) ?? [])],
    lastAnswer: async (taskId) => {
      const text = answers.get(taskId);
      if (text === 'BROKEN') throw new Error('no log');
      return text === undefined ? undefined : { text, clipped: false };
    },
    lastSaid: async (taskId) => said.get(taskId) ?? [],
    linkOf: (_project, taskId) => `/task/${taskId}`,
    startTask: async (_project, order, files, goes) => {
      if (startTask) return startTask();
      const channelId = placeOf(order.userId);
      const no = goes(channelId);
      if (no) return { state: 'refused', message: no };
      const said = onSend(order);
      if (said) return said;
      const taskId = `new${slack.size + 1}`;
      put(taskId, {
        title: order.title,
        group: 'running',
        ownerId: order.userId,
        channelId,
      });
      goingOn.add(taskId);
      arrived.push({ order, files: files.map((file) => file.name) });
      return { state: 'sent', taskId };
    },
    sendToTask: async (_project, order, files) => {
      const said = onSend(order);
      if (said) return said;
      arrived.push({ order, files: files.map((file) => file.name) });
      return { state: 'sent', taskId: order.taskId };
    },
    findOrder: async (_project, order) =>
      findOrder
        ? findOrder()
        : arrived.some((each) => each.order.id === order.id)
          ? { taskId: order.taskId }
          : undefined,
    reopen: (...args) => reopen(...args),
    leaveFor: (_project, post) => {
      asked.add(post.id);
      return leave.get(post.id);
    },
    nameOf: (userId) => ({ [OWNER]: 'Owner', [GUEST]: 'Guest' })[userId] ?? userId,
    langOf: (userId) => reads[userId],
    account: async () => ({ env: {}, model: 'm' }),
    think: async (input) => {
      turns.push(input);
      const tools = new Map(input.tools.map((each) => [each.name, each]));
      const read = [
        input.systemPrompt,
        ...input.content.map((block) => (block.type === 'text' ? block.text : '[img]')),
      ];
      const text = await script({
        read: read.join('\n'),
        call: async (name, args = {}) => JSON.parse((await tools.get(name)?.run(args as never))?.text ?? 'null'),
        signal: input.signal,
        write: (written) => input.onText?.(written),
      });
      return {
        end: input.signal.aborted ? 'stopped' : text === FAILS ? 'failed' : 'done',
        text: text === FAILS ? '' : text,
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          cacheReadInputTokens: 5,
          cacheCreationInputTokens: 1,
          totalCostUsd: 0.01,
        } as never,
      };
    },
    reads: (_project, userId) => userId !== removed,
    remind: async (_project, userId, waits) => {
      reminded.push({ userId, waits: [...waits] });
      await remind();
    },
    changed: () => changed(),
    growing: () => {},
  };
  return new ProjectChats(host, dataDir, () => Date.now());
}

/** Everything of the running bot is gone; the files and Slack are not. */
async function killAndRestart(): Promise<void> {
  chats.forget(project.id);
  chats.shutdown();
  vault = new ProjectVault(dataDir);
  setProjectVault(vault);
  project = vault.get(project.id) as Project;
  chats = bot();
  await chats.boot();
  await settle();
}

const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(0);
};
const say = async (text: string, over: Partial<Parameters<ProjectChats['say']>[1]> = {}) => {
  const said = chats.say(project, { userId: OWNER, text, ...over });
  await settle();
  return said?.post as ChatPost;
};
const posts = () => chats.chat(project.id).read().posts;
const written = () => posts().filter((post) => post.by === 'project');
const last = () => written()[written().length - 1] as ChatPost;
const ended = async (taskId: string, at = Date.now(), over = {}) => {
  goingOn.delete(taskId);
  chats.taskNews(project.id, { id: `${taskId}:${at}`, taskId, kind: 'done', at, ...over });
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-chats-'));
  vault = new ProjectVault(dataDir);
  setProjectVault(vault);
  channels.set(OPEN, { isPrivate: false }).set(CLOSED, { isPrivate: true });
  const made = vault.create(OWNER, { name: 'Rocket', channelId: OPEN });
  if (!made.ok) throw new Error(made.message);
  project = made.project;
  slack = new Map();
  arrived = [];
  waits = new Map();
  goingOn = new Set();
  answers = new Map();
  said = new Map();
  turns = [];
  leave = new Map();
  asked = new Set();
  reminded = [];
  remind = async () => {};
  removed = undefined;
  more = new Map();
  onSend = () => undefined;
  placeOf = () => project.channelId ?? OPEN;
  changed = () => {};
  startTask = undefined;
  findOrder = undefined;
  reopen = async (_project, taskId) => ({ ok: true, taskId });
  script = () => 'ok';
  reads = {};
  chats = bot();
  await chats.boot();
  chats.open(project.id);
});
afterEach(() => {
  chats.shutdown();
  vi.useRealTimers();
  setProjectVault(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('a message is not a new task (O2, O5, O6)', () => {
  it('answers here: no task is made', async () => {
    script = () => 'It is Tuesday.';
    await say('what day is it?');
    expect(arrived).toEqual([]);
    expect(last()).toMatchObject({ text: 'It is Tuesday.', by: 'project' });
    expect(posts()[0].state).toBe('answered');
  });

  it('a task gets the host’s own words in the language of whoever asked for it', async () => {
    vault.allow(project.id, { userId: GUEST, by: OWNER });
    reads = { [OWNER]: 'ko', [GUEST]: 'en' };
    script = async ({ call }) => {
      await call('start_task', { title: 'Review A', context: 'Only A is yours.' });
      return 'Started.';
    };
    await say('Review A, please.', { userId: GUEST });
    expect(arrived[0].order.text).toMatch(/^\[From the project chat\]\n/);
    expect(arrived[0].order.text).not.toMatch(/[가-힣]/);
    await say('Review A as well.');
    expect(arrived[1].order.text).toMatch(/^\[프로젝트 채팅에서 전달\]\n/);
    // What a report sets off is theirs too: nobody has a page open then.
    script = async ({ call }) => {
      await call('start_task', { title: 'Merge A', context: '', after_task: 'new1' });
      return 'ok';
    };
    await ended('new1');
    await settle(NEWS_QUIET_MS);
    expect(arrived[2].order).toMatchObject({ title: 'Merge A', userId: GUEST });
    expect(arrived[2].order.text).toMatch(/^\[From the project chat\]\n/);
  });

  it('who never chose a language gets that of the page the words were written on', async () => {
    script = async ({ call }) => {
      await call('start_task', { title: 'Review A', context: '' });
      return 'Started.';
    };
    await runWithDisplayLang('en', () => say('Review A, please.'));
    await say('And once more.');
    expect(arrived.map(({ order }) => order.text.split('\n')[0])).toEqual([
      '[From the project chat]',
      '[프로젝트 채팅에서 전달]',
    ]);
  });

  it('an order for a closed task is one order, whatever language it is written in the second time', async () => {
    put('a', { over: true, result: 'Three points were made.' });
    reopen = async () => ({ ok: false, message: 'gone' });
    reads = { [OWNER]: 'en' };
    const given: { task?: { id: string } }[] = [];
    script = async ({ call }) => {
      given.push(await call('instruct_task', { task: 'a', context: 'go on' }));
      reads = { [OWNER]: 'ko' };
      given.push(await call('instruct_task', { task: 'a', context: 'go on' }));
      return 'ok';
    };
    await say('go on with A');
    expect(arrived).toHaveLength(1);
    expect(arrived[0].order.text).toContain('The earlier task cannot be opened again');
    expect(arrived[0].order.text).not.toMatch(/[가-힣]/);
    expect(given.map((each) => each.task?.id)).toEqual(['new2', 'new2']);
  });

  it('the page’s language stays with an order that outlives the request, a pressed suggestion’s too', async () => {
    script = async ({ call }) => {
      await call('suggest_tasks', { items: [{ title: 'Paint', context: 'blue' }] });
      return 'ok';
    };
    await runWithDisplayLang('en', () => say('what next?'));
    const catalog = path.join(__dirname, '../../../../packages/common/src/i18n-catalog/en-text.json');
    registerDisplayCatalog('en', JSON.parse(fs.readFileSync(catalog, 'utf8')));
    onSend = () => ({ state: 'unknown' });
    const { id } = last().suggestions?.[0] ?? { id: '' };
    await runWithDisplayLang('en', () => chats.start(project, id, OWNER));
    await settle(ORDER_LOST_MS + 3 * LOOK_AGAIN_MS);
    expect(last().text).toMatch(/^Couldn't start the task “Paint”/);
  });

  it('an order that was lost is told in the language of the one who asked', async () => {
    const catalog = path.join(__dirname, '../../../../packages/common/src/i18n-catalog/en-text.json');
    registerDisplayCatalog('en', JSON.parse(fs.readFileSync(catalog, 'utf8')));
    reads = { [OWNER]: 'en' };
    onSend = () => ({ state: 'unknown' });
    script = async ({ call }) => {
      await call('start_task', { title: 'Paint', context: '' });
      return 'Started.';
    };
    await say('paint');
    onSend = () => ({ state: 'refused', message: '프로젝트를 보관해서 보내지 않았습니다' });
    script = () => 'ok';
    await killAndRestart();
    expect(last().text).toBe(
      "Couldn't start the task “Paint”: Not sent, because the project was archived. Say so if you want it tried again.",
    );
  });

  it('two pieces of work are two tasks at once, each with the words as they were written', async () => {
    script = async ({ call }) => {
      await Promise.all([
        call('start_task', { title: 'Review A', context: 'Only A is yours.' }),
        call('start_task', { title: 'Review B', context: 'Only B is yours.' }),
      ]);
      return 'Two tasks.';
    };
    await say('Review  repository A and B, please.\n$and "this"');
    expect(arrived.map(({ order }) => order.title)).toEqual(['Review A', 'Review B']);
    for (const { order } of arrived) {
      expect(order.text).toMatch(/^\[프로젝트 채팅에서 전달\]/);
      expect(order.text).toContain('Review  repository A and B, please.\n$and "this"');
      expect(order.text.indexOf('Review  repository')).toBeLessThan(order.text.indexOf('is yours.'));
      expect(order.userId).toBe(OWNER);
    }
    expect(last().tasks).toEqual([
      { how: 'new', taskId: 'new1' },
      { how: 'new', taskId: 'new2' },
    ]);
  });

  it('goes on in the task that is there, and says so', async () => {
    put('a');
    script = async ({ call }) => {
      const { tasks } = await call('list_tasks', { words: 'task a' });
      await call('instruct_task', { task: tasks[0].id, context: 'Point 1 of your review.' });
      return 'Sent to [Task a](task:a), and [made up](task:zzz).';
    };
    await say('fix point 1');
    expect(arrived.map(({ order }) => [order.how, order.taskId])).toEqual([['again', 'a']]);
    expect(last().tasks).toEqual([{ how: 'again', taskId: 'a' }]);
    // Only a task the turn met becomes a link.
    expect(last().text).toBe(`Sent to [Task a](/dashboard/projects/${project.id}#task=a), and made up.`);
  });

  it('a task that waits in its person’s line is named without a link: its number is another one once it starts', async () => {
    slack.set('line:utq_1', task('line:utq_1', { title: 'Wash it', sessionKey: undefined, threadKey: 'k9' }));
    script = async ({ call }) => {
      await call('list_tasks');
      return 'Next is [Wash it](task:line:utq_1).';
    };
    await say('what is next?');
    expect(last().text).toBe('Next is Wash it.');
  });

  it('a closed task is opened again; one that cannot be is a new task with what is on record of it', async () => {
    put('a', { group: 'done', sessionKey: undefined, request: 'review A', result: 'three points' });
    const asked: string[] = [];
    reopen = async (_project, taskId, by) => {
      asked.push(`${taskId} ${by}`);
      return { ok: true, taskId };
    };
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: 'go on' });
      return 'ok';
    };
    await say('go on with A');
    expect(asked).toEqual([`a ${OWNER}`]);
    expect(arrived[0].order).toMatchObject({ how: 'again', taskId: 'a' });

    reopen = async () => ({ ok: false, message: '대화 기록이 없어요' });
    let told: { note?: string } = {};
    script = async ({ call }) => {
      told = await call('instruct_task', { task: 'a', context: 'go on, please' });
      return 'ok';
    };
    await say('once more');
    expect(arrived[1].order).toMatchObject({ how: 'new' });
    expect(arrived[1].order.text).toContain('three points');
    expect(told.note).toContain('대화 기록이 없어요');
  });

  it('a task whose pull request was merged is still open: it takes the order without being opened again', async () => {
    put('a', { group: 'done' });
    put('b', { group: 'done', over: true });
    const opened: string[] = [];
    reopen = async (_project, taskId) => {
      opened.push(taskId);
      return { ok: true, taskId };
    };
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: '' });
      await call('instruct_task', { task: 'b', context: '' });
      return 'ok';
    };
    await say('one more thing in both');
    expect(opened).toEqual(['b']);
    expect(arrived.map(({ order }) => order.taskId)).toEqual(['a', 'b']);
  });

  it('a thread that took another card since is one task, by either number', async () => {
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: '' });
      return 'ok';
    };
    put('a');
    await say('fix the first');
    slack.delete('a');
    put('a2', { earlier: ['a'] });
    let seen: any;
    script = async ({ call }) => {
      seen = await call('read_task', { task: 'a' });
      return 'ok';
    };
    await say('how is it?');
    expect(seen.id).toBe('a2');
    // Its end is news of the same work, and what follows from it is on the same words.
    script = async ({ call, read }) => {
      if (!read.includes('<task-news>')) return 'ok';
      expect(read).toContain('fix the first');
      await call('instruct_task', { task: 'a2', context: 'and now the second', after_task: 'a2' });
      return 'done';
    };
    await ended('a');
    await settle(NEWS_QUIET_MS);
    expect(arrived.map(({ order }) => [order.taskId, order.words, !!order.own])).toEqual([
      ['a', 'fix the first', false],
      ['a2', 'fix the first', true],
    ]);
  });

  it('files go to the model and on to the task', async () => {
    script = async ({ call, read }) => {
      expect(read).toContain('[img]');
      await call('start_task', { title: 'Fix the picture', context: '' });
      return 'ok';
    };
    await say('fix this', { files: [{ name: 'shot.png', mimetype: 'image/png', data: Buffer.from('png') }] });
    expect(arrived[0].files).toEqual(['shot.png']);
  });
});

describe('the person’s work queue (O15, S10)', () => {
  it('with a limit of one and a task that runs, the chat answers before the task ends, and takes no place', async () => {
    put('a', { group: 'running' });
    goingOn.add('a');
    const running = [{ sessionKey: `work:${OPEN}:a`, channel: OPEN, threadTs: 'a', userId: OWNER, startedAt: 1 }];
    const queue = new UserTaskQueue({
      store: { load: () => undefined, save: () => undefined },
      limitFor: () => 1,
      runningTasks: () => running as never,
      start: () => undefined,
      interrupt: () => 'stopped',
    });
    setActiveUserTaskQueue({ queue, limits: {} as never, release: () => undefined });
    try {
      // The same person's next task would have to wait.
      expect(queue.hasFreeSlot(OWNER, 'work:C0OPEN:next')).toBe(false);
      script = () => 'A is still running.';
      await say('how is it going?');
      expect(last().text).toBe('A is still running.');
      expect(goingOn.has('a')).toBe(true);
      expect(queue.snapshot().entries).toEqual([]);
    } finally {
      setActiveUserTaskQueue(undefined);
    }
  });
});

describe('what is written while it answers is not lost (O22)', () => {
  it('takes the next turn, in one with what the same person wrote after it', async () => {
    let go = () => {};
    script = () => new Promise((resolve) => (go = () => resolve('first')));
    await say('one');
    await say('two');
    await say('three');
    expect(posts().map((post) => post.state)).toEqual(['running', 'queued', 'queued']);
    script = ({ read }) => (read.includes('two') && read.includes('three') ? 'both' : 'missing');
    go();
    await settle();
    expect(written().map((post) => post.text)).toEqual(['first', 'both']);
    expect(last().answers).toHaveLength(2);
  });

  it('what stood in line behind another order is not given any more once the reply is stopped', async () => {
    let first = (_sent: OrderSent) => {};
    startTask = () => new Promise((resolve) => (first = resolve));
    const why: string[] = [];
    script = async ({ call }) => {
      const both = ['A', 'B'].map((name) => call('start_task', { title: name, context: '' }));
      for (const each of await Promise.all(both)) if (each.why) why.push(each.why);
      return 'ok';
    };
    await say('do A and B');
    chats.stop(project.id, chats.chat(project.id).read().turn?.id ?? '');
    startTask = undefined;
    first({ state: 'refused', message: 'no' });
    await settle(LOOK_AGAIN_MS);
    expect(chats.chat(project.id).read().orders).toHaveLength(1);
    expect(why).toHaveLength(2);
    expect(arrived).toEqual([]);
  });

  it('nor once the model is gone', async () => {
    let first = (_sent: OrderSent) => {};
    startTask = () => new Promise((resolve) => (first = resolve));
    script = async ({ call }) => {
      for (const name of ['A', 'B']) void call('start_task', { title: name, context: '' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error('the model is away');
    };
    await say('do A and B');
    await settle(LOOK_AGAIN_MS);
    startTask = undefined;
    first({ state: 'refused', message: 'no' });
    await settle(LOOK_AGAIN_MS);
    expect(chats.chat(project.id).read().orders).toHaveLength(1);
    expect(arrived).toEqual([]);
  });

  it('an answer that stood in line is not given to the question that came instead', async () => {
    put('a');
    let first = (_sent: OrderSent) => {};
    startTask = () => new Promise((resolve) => (first = resolve));
    waits.set('a', { kind: 'question', id: 'q1', text: 'Which colour?', at: Date.now() - 1 });
    let answer: { ok?: boolean; why?: string } = {};
    script = async ({ call }) => {
      const started = call('start_task', { title: 'B', context: '' });
      const passed = call('pass_answer', { task: 'a' });
      await Promise.resolve();
      waits.set('a', { kind: 'question', id: 'q1', text: 'Which size?', at: Date.now() + 1000 });
      first({ state: 'sent', taskId: 'b' });
      await started;
      answer = await passed;
      return 'ok';
    };
    await say('Blue.');
    expect(answer.why).toContain('after the person wrote');
    expect(arrived).toEqual([]);
  });

  it('nor to one that came instead and does not say when it was asked', async () => {
    put('a');
    let first = (_sent: OrderSent) => {};
    startTask = () => new Promise((resolve) => (first = resolve));
    waits.set('a', { kind: 'question', id: 'q1', text: 'Which colour?' });
    let answer: { why?: string } = {};
    script = async ({ call }) => {
      const started = call('start_task', { title: 'B', context: '' });
      const passed = call('pass_answer', { task: 'a' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      waits.set('a', { kind: 'question', id: 'q2', text: 'Which size?' });
      first({ state: 'sent', taskId: 'b' });
      await started;
      answer = await passed;
      return 'ok';
    };
    await say('Blue.');
    await settle(LOOK_AGAIN_MS);
    expect(answer.why).toContain('after the person wrote');
    expect(arrived).toEqual([]);
  });

  it('a stopped reply stays as far as it got', async () => {
    script = ({ signal, write }) =>
      new Promise((resolve) => {
        write('Half');
        signal.addEventListener('abort', () => resolve('Half'));
      });
    await say('long answer please');
    expect(chats.growing(project.id)?.text).toBe('Half');
    const { turn } = chats.chat(project.id).read();
    expect(chats.stop(project.id, 't-0')).toBe(false);
    expect(chats.stop(project.id, turn?.id ?? '')).toBe(true);
    await settle();
    expect(last()).toMatchObject({ text: 'Half', cut: 'stopped' });
  });
});

describe('news of tasks (O9, O10, O11)', () => {
  const reports = () =>
    turns.filter((turn) => turn.content.some((b) => b.type === 'text' && b.text.includes('<task-news>')));

  it('two ends within five seconds are one post with both (S7)', async () => {
    put('a');
    put('b');
    await ended('a');
    await settle(4_900);
    await ended('b');
    expect(reports()).toEqual([]);
    script = ({ read }) => (read.includes('"a"') && read.includes('"b"') ? 'Both are done.' : 'one is missing');
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.text)).toEqual(['Both are done.']);
    expect(last().tasks?.map((ref) => ref.taskId)).toEqual(['a', 'b']);
  });

  it('a step of a goal is not told as an end; when the task comes to rest it is told once, as it ended last', async () => {
    put('a');
    await ended('a', 1);
    // For a moment nothing of it runs: the next step is on its way.
    await settle(NEWS_QUIET_MS - 1_000);
    goingOn.add('a');
    await settle(LOOK_AGAIN_MS * 3);
    expect(reports()).toEqual([]);
    answers.set('a', 'all steps done');
    script = ({ read }) => (read.includes('all steps done') ? 'Done.' : 'wrong');
    await ended('a', 2);
    await settle(NEWS_QUIET_MS);
    await settle(LOOK_AGAIN_MS * 3);
    expect(written().map((post) => post.text)).toEqual(['Done.']);
  });

  it('a goal that ends without another turn is told when it is looked at again', async () => {
    put('a');
    await chats.boot();
    goingOn.add('a');
    chats.taskNews(project.id, { id: 'a:1', taskId: 'a', kind: 'done', at: Date.now() });
    await settle(NEWS_QUIET_MS);
    expect(written()).toEqual([]);
    goingOn.delete('a');
    await settle(LOOK_AGAIN_MS + NEWS_QUIET_MS);
    expect(written()).toHaveLength(1);
  });

  it('nothing new: no post, and it is not told later', async () => {
    put('a');
    script = () => NOTHING_NEW;
    await ended('a');
    await settle(NEWS_QUIET_MS);
    await settle(LOOK_AGAIN_MS * 3);
    expect(written()).toEqual([]);
    expect(reports()).toHaveLength(1);
  });

  it('a question that was answered meanwhile is not told', async () => {
    put('a');
    waits.set('a', { kind: 'question', id: 'q1', text: 'Red or blue?' });
    goingOn.add('a');
    chats.taskNews(project.id, { id: 'a:q1', taskId: 'a', kind: 'question', at: Date.now() });
    waits.delete('a');
    await settle(NEWS_QUIET_MS);
    expect(reports()).toEqual([]);
  });

  it('gives the next step of what was asked, on the account of who asked, and nothing beyond (S4)', async () => {
    script = async ({ call }) => {
      await call('start_task', { title: 'Fix the plan', context: '' });
      return 'Planning.';
    };
    await say('fix the plan, then build it');
    answers.set('new1', 'The plan is fixed.');
    let refused: { why?: string } = {};
    script = async ({ call }) => {
      refused = await call('start_task', { title: 'Something else', context: '' });
      await call('start_task', { title: 'Build', context: 'The plan is fixed.', after_task: 'new1' });
      return 'Now it is being built.';
    };
    await ended('new1');
    await settle(NEWS_QUIET_MS);
    expect(refused.why).toContain('after_task');
    expect(arrived[1].order).toMatchObject({ title: 'Build', own: true, userId: OWNER });
    expect(arrived[1].order.text).toContain('fix the plan, then build it');
    expect(last().tasks).toEqual([
      { how: 'new', taskId: 'new2' },
      { how: 'report', taskId: 'new1' },
    ]);
  });
});

describe('a bot that dies (S9)', () => {
  const report: Script = async ({ read }) => (read.includes('<task-news>') ? 'A is done.' : 'ok');

  it('at the moment a task ends: the report is there once', async () => {
    put('a');
    script = report;
    goingOn.delete('a');
    chats.taskNews(project.id, { id: 'a:5', taskId: 'a', kind: 'done', at: Date.now() });
    await killAndRestart();
    // The next start says the same end again, by the same number.
    chats.taskNews(project.id, { id: 'a:5', taskId: 'a', kind: 'interrupted', at: Date.now() });
    await settle(NEWS_QUIET_MS);
    await settle(LOOK_AGAIN_MS * 3);
    expect(written().map((post) => post.text)).toEqual(['A is done.']);
  });

  /** The bot is killed in the turn's last moment, before its chat was told: only the task's own record knows. */
  const turnOf = (taskId: string, at: number) => {
    put(taskId);
    vault.openTurn(taskId, { at, request: 'count the leaks' });
  };

  it('between the end of a task’s turn and the word of it: the next bot finds the end, and tells it once', async () => {
    turnOf('a', 5);
    script = report;
    vault.closeTurn(5);
    await killAndRestart();
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.text)).toEqual(['A is done.']);
    // Heard: a later start does not say it again.
    await killAndRestart();
    await settle(LOOK_AGAIN_MS * 3);
    expect(written()).toHaveLength(1);
    expect(vault.recordOf('a')?.unheard).toBeUndefined();
  });

  it('in the middle of a task’s turn: the chat says that it was cut, and what of it is lost', async () => {
    turnOf('a', 5);
    const read: string[] = [];
    script = (model) => {
      read.push(model.read);
      return 'A was cut.';
    };
    chats.shutdown();
    vault = new ProjectVault(dataDir);
    vault.settleOpenTurns();
    await killAndRestart();
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.text)).toEqual(['A was cut.']);
    expect(read[0]).toContain('"kind": "interrupted"');
    expect(read[0]).toContain('count the leaks');
    await killAndRestart();
    await settle(LOOK_AGAIN_MS * 3);
    expect(written()).toHaveLength(1);
  });

  it('in the middle of a turn that the next bot takes up again: only its real end is told', async () => {
    turnOf('a', 5);
    script = ({ read }) => (read.includes('"kind": "done"') ? 'A is done.' : 'A was cut.');
    chats.shutdown();
    vault = new ProjectVault(dataDir);
    vault.settleOpenTurns();
    goingOn.add('a');
    await killAndRestart();
    await settle(LOOK_AGAIN_MS * 3);
    expect(written()).toEqual([]);
    await ended('a', 9);
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.text)).toEqual(['A is done.']);
  });

  it('while it writes the report: the report is there once', async () => {
    put('a');
    script = () => new Promise(() => {});
    await ended('a');
    await settle(NEWS_QUIET_MS);
    expect(chats.chat(project.id).read().turn?.kind).toBe('report');
    script = report;
    await killAndRestart();
    await settle(LOOK_AGAIN_MS * 3);
    expect(written().map((post) => post.text)).toEqual(['A is done.']);
  });

  it('after it gave an order and before it answered: the order is not given twice', async () => {
    const start = (more = {}) => ({ title: 'Review A', context: 'in other words', ...more });
    script = async ({ call }) => {
      await call('start_task', { title: 'Review A', context: 'please' });
      return new Promise(() => {});
    };
    await say('review A');
    expect(arrived).toHaveLength(1);
    let refused: { why?: string } = {};
    script = async ({ call, read }) => {
      expect(read).toContain('started “Review A”');
      refused = await call('start_task', start());
      return 'Started.';
    };
    await killAndRestart();
    expect(refused.why).toContain('Review A');
    expect(arrived).toHaveLength(1);
    expect(written().map((post) => post.text)).toEqual(['Started.']);
  });

  it('an answer that says nothing at all is none: it can be asked again; one that only gave an order stands', async () => {
    script = () => '  ';
    const post = await say('hello');
    expect(posts()).toMatchObject([{ state: 'failed', error: expect.any(String) }]);
    script = async ({ call }) => {
      await call('start_task', { title: 'Review A', context: '' });
      return '';
    };
    chats.sayAgain(project.id, post.id);
    await settle();
    expect(posts()).toMatchObject([{ state: 'answered' }, { text: '', tasks: [{ how: 'new' }] }]);
  });

  it('the turn is given up while an order is still on its way, and the post is asked again: it is not given twice', async () => {
    let tries = 0;
    let arrives = (_sent: OrderSent) => {};
    startTask = () => {
      tries += 1;
      return new Promise((resolve) => {
        arrives = resolve;
      });
    };
    script = async ({ call }) => {
      void call('start_task', { title: 'Review A', context: 'please' });
      return FAILS;
    };
    const post = await say('review A');
    expect(posts()[0]).toMatchObject({ state: 'failed' });
    let refused: { why?: string } = {};
    script = async ({ call, read }) => {
      expect(read).toContain('started “Review A”');
      refused = await call('start_task', { title: 'Review A', context: 'in other words' });
      return 'It is on its way.';
    };
    expect(chats.sayAgain(project.id, post.id)).toBe(true);
    await settle();
    expect(refused.why).toContain('Review A');
    expect(last().text).toBe('It is on its way.');
    put('new1');
    arrives({ state: 'sent', taskId: 'new1' });
    await settle(ORDER_LOST_MS + 2 * LOOK_AGAIN_MS);
    expect(tries).toBe(1);
    expect(chats.chat(project.id).read().orders).toMatchObject([{ state: 'sent', taskId: 'new1' }]);
  });

  it('between writing an order down and sending it: the host sends it when it is back, once', async () => {
    onSend = () => ({ state: 'unknown' });
    script = async ({ call }) => {
      await call('start_task', { title: 'Review A', context: '' });
      return 'Started.';
    };
    await say('review A');
    expect(arrived).toEqual([]);
    onSend = () => undefined;
    await killAndRestart();
    expect(arrived.map(({ order }) => order.title)).toEqual(['Review A']);
    await killAndRestart();
    expect(arrived).toHaveLength(1);
  });

  it('after the task took it and before that was written down: it is found, and not sent again', async () => {
    onSend = (order) => {
      arrived.push({ order, files: [] });
      return { state: 'unknown' };
    };
    put('a');
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: '' });
      return 'Sent.';
    };
    await say('go on');
    onSend = () => undefined;
    await killAndRestart();
    expect(arrived).toHaveLength(1);
    expect(chats.chat(project.id).unsettledOrders()).toEqual([]);
  });

  it('again and again in the same turn: it stops and says so, and what is written next is answered', async () => {
    script = () => new Promise(() => {});
    await say('the killer');
    for (let n = 0; n < 3; n += 1) await killAndRestart();
    expect(posts()[0]).toMatchObject({ state: 'failed', error: expect.stringContaining('여러 번') });
    script = () => 'fine';
    await say('hello');
    expect(last().text).toBe('fine');
  });

  it('the same chat goes on days later, and knows what was said (S15)', async () => {
    script = () => 'The rocket is blue.';
    await say('what colour is the rocket?');
    await killAndRestart();
    vi.setSystemTime(Date.now() + 5 * 86_400_000);
    script = ({ read }) => (read.includes('The rocket is blue.') ? 'I know.' : 'What rocket?');
    await say('and the one from before?');
    expect(last().text).toBe('I know.');
  });
});

describe('what the chat may not do (O13, O14, O16)', () => {
  it('a permission is given only in its task: nothing is sent, and the link is said (S8)', async () => {
    put('a', { group: 'answer', note: 'permission' });
    waits.set('a', { kind: 'permission', id: 'p1', text: 'rm -r build' });
    const said: { why?: string }[] = [];
    script = async ({ call }) => {
      said.push(await call('instruct_task', { task: 'a', context: 'approved' }));
      said.push(await call('pass_answer', { task: 'a' }));
      return 'Answer there.';
    };
    await say('go ahead');
    expect(arrived).toEqual([]);
    for (const { why } of said) expect(why).toContain('/task/a');
  });

  it('an ordinary question gets the person’s own words and nothing the project adds; one that cannot be undone gets none', async () => {
    put('a');
    waits.set('a', { kind: 'question', id: 'q1', text: 'Red or blue?' });
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: 'I would take red' });
      await call('pass_answer', { task: 'a' });
      return 'ok';
    };
    await say('blue');
    expect(arrived).toHaveLength(1);
    expect(arrived[0].order.text).toMatch(/^\[프로젝트 채팅에서 전달\]\n\n사용자가 채팅에 쓴 말 \(그대로\):\nblue\n/);
    expect(arrived[0].order.text).not.toContain('I would take red');
    for (const text of ['PR을 머지할까요?', 'Deploy to prod now?', '테이블을 삭제할까요?', '올릴까요? push']) {
      waits.set('a', { kind: 'question', id: text, text });
      await say('yes');
    }
    expect(arrived).toHaveLength(1);
  });

  it('no one wrote: no question is answered', async () => {
    put('a');
    waits.set('a', { kind: 'question', id: 'q1', text: 'Red or blue?' });
    let said: { why?: string } = {};
    script = async ({ call }) => {
      said = await call('pass_answer', { task: 'a' });
      return 'It asks for a colour.';
    };
    chats.taskNews(project.id, { id: 'a:q1', taskId: 'a', kind: 'question', at: Date.now() });
    await settle(NEWS_QUIET_MS);
    expect(said.why).toContain('No one wrote');
    expect(arrived).toEqual([]);
  });

  it('a number of another project is no task here, and changes nothing (S13)', async () => {
    const other = vault.create(OWNER, { name: 'Other' });
    if (!other.ok) throw new Error(other.message);
    vault.join(other.project.id, {
      taskId: 'theirs',
      sessionKey: 'work:C1:9',
      channelId: OPEN,
      title: '',
      request: '',
      result: '',
      lastActivityAt: 0,
      costUsd: 0,
      links: [],
    });
    const said: { ok?: boolean }[] = [];
    script = async ({ call }) => {
      for (const tool of ['read_task', 'instruct_task', 'pass_answer']) {
        said.push(await call(tool, { task: 'theirs', context: 'x' }));
      }
      said.push(await call('suggest_tasks', { items: [{ title: 'x', context: 'x', task: 'theirs' }] }));
      return 'No.';
    };
    await say('look at theirs');
    expect(said.map((each) => each.ok)).toEqual([false, false, false, false]);
    expect(arrived).toEqual([]);
    expect(last().suggestions).toBeUndefined();
  });

  it(`at most ${NEW_TASKS_PER_TURN} new tasks in a turn, and the post says that it stopped`, async () => {
    script = async ({ call }) => {
      for (let n = 0; n < NEW_TASKS_PER_TURN + 3; n += 1) await call('start_task', { title: `Part ${n}`, context: '' });
      return 'That was many.';
    };
    await say('everything');
    expect(arrived).toHaveLength(NEW_TASKS_PER_TURN);
    expect(last().cut).toBe('limit');
  });

  it(`at most ${OWN_ORDERS_MAX} orders by itself until a person writes again, also over a restart`, async () => {
    script = async ({ call }) => {
      await call('start_task', { title: 'Step 0', context: '' });
      return 'ok';
    };
    await say('go through all the steps');
    let step = 0;
    const next: Script = async ({ call }) => {
      step += 1;
      await call('start_task', { title: `Step ${step}`, context: '', after_task: `new${step}` });
      return 'next';
    };
    for (let n = 1; n <= OWN_ORDERS_MAX + 2; n += 1) {
      script = next;
      if (slack.has(`new${n}`)) await ended(`new${n}`);
      await settle(NEWS_QUIET_MS);
      if (n === 5) await killAndRestart();
    }
    expect(arrived.filter(({ order }) => order.own)).toHaveLength(OWN_ORDERS_MAX);
    expect(last().cut).toBe('limit');
    script = () => 'ok';
    await say('go on');
    expect(chats.chat(project.id).ownOrders()).toBe(0);
  });

  it('the same order for the same words is given once', async () => {
    put('a');
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: 'Do it.' });
      await call('instruct_task', { task: 'a', context: ' do  it. ' });
      return 'ok';
    };
    await say('do it');
    expect(arrived).toHaveLength(1);
  });

  it('has only the chat’s own tools', async () => {
    await say('hello');
    expect(turns[0].tools.map((each) => each.name).sort()).toEqual([
      'find_posts',
      'instruct_task',
      'list_tasks',
      'pass_answer',
      'project_memory',
      'read_post',
      'read_task',
      'start_task',
      'suggest_tasks',
    ]);
  });
});

it('a bot that is shut down in a reply neither ends it nor starts another: the next one gives it (S9)', async () => {
  let release = (_text: string) => {};
  script = () => new Promise<string>((resolve) => (release = resolve));
  await say('hello');
  chats.shutdown();
  release('half an answer');
  await settle(LOOK_AGAIN_MS);
  expect(turns).toHaveLength(1);
  expect(turns[0].signal.aborted).toBe(true);
  expect(written()).toEqual([]);
  script = () => 'Hello.';
  await killAndRestart();
  expect(written().map((post) => post.text)).toEqual(['Hello.']);
});

it('words that come before the bot has looked at what it left wait, and do not lose the reply it died in', async () => {
  script = () => new Promise<string>(() => {});
  await say('first');
  chats.forget(project.id);
  chats.shutdown();
  chats = bot();
  script = ({ read }) => (/<message[^>]*>\nsecond/.test(read) ? 'To second.' : 'To first.');
  await say('second');
  expect(turns).toHaveLength(1);
  await chats.boot();
  await settle();
  expect(written().map((post) => post.text)).toEqual(['To first.', 'To second.']);
});

describe('suggestions (O8, S6)', () => {
  it('name no task by its number, to a person or to the task that gets it', async () => {
    const a = '2b4e4d5f-19f7-4de2-b418-009a7e7cf9ab';
    put(a);
    script = async ({ call }) => {
      const context = `Task A (${a}) changes the same page; see [${a}] and task:${a}.`;
      await call('suggest_tasks', { items: [{ title: 'Paint it', context }] });
      await call('start_task', { title: 'Wash it', context });
      return 'ok';
    };
    await say('paint and wash');
    expect(last().suggestions?.[0].context).toBe('Task A changes the same page; see and task.');
    expect(arrived[0].order.text).not.toContain(a);
  });

  it('start nothing until they are pressed, then once, with the words they came from', async () => {
    script = async ({ call }) => {
      await call('suggest_tasks', { items: [{ title: 'Paint it', context: 'Blue.' }] });
      return 'Shall I?';
    };
    await say('the rocket needs paint');
    expect(arrived).toEqual([]);
    const [suggestion] = last().suggestions ?? [];
    const [first, second] = await Promise.all([
      chats.start(project, suggestion.id, OWNER),
      chats.start(project, suggestion.id, OWNER),
    ]);
    expect([first.state, second.state].sort()).toEqual(['refused', 'sent']);
    expect(arrived).toHaveLength(1);
    expect(arrived[0].order.text).toContain('the rocket needs paint');
    expect(last().suggestions?.[0]).toMatchObject({ state: 'started', startedTaskId: 'new1', startedBy: OWNER });
  });

  it('one that did not start can be pressed again', async () => {
    script = async ({ call }) => {
      await call('suggest_tasks', { items: [{ title: 'Paint it', context: '' }] });
      return 'Shall I?';
    };
    await say('paint');
    const [suggestion] = last().suggestions ?? [];
    onSend = () => ({ state: 'refused', message: '채널이 없습니다' });
    expect(await chats.start(project, suggestion.id, OWNER)).toEqual({ state: 'refused', message: '채널이 없습니다' });
    onSend = () => undefined;
    expect((await chats.start(project, suggestion.id, OWNER)).state).toBe('sent');
  });

  it('what people want kept goes to the memory, and every later turn reads it', async () => {
    script = async ({ call }) => {
      await call('project_memory', { op: 'add', kind: 'decision', title: 'Suggest first and wait' });
      return 'Noted.';
    };
    await say('from now on suggest first and wait');
    script = ({ read }) => (read.includes('Suggest first and wait') ? 'I will.' : 'forgot');
    await say('new thing');
    expect(last().text).toBe('I will.');
  });
});

describe('other people (O17, S11)', () => {
  it('words that wait for the owner run nothing; once let in, their task is on the account of who wrote them', async () => {
    script = async ({ call }) => {
      await call('start_task', { title: 'Guest work', context: '' });
      return 'Started.';
    };
    const post = await runWithDisplayLang('en', () => say('do this', { userId: GUEST, held: true }));
    await settle(LOOK_AGAIN_MS);
    expect(turns).toEqual([]);
    expect([...asked]).toEqual([post.id]);
    leave.set(post.id, { by: OWNER });
    chats.look();
    await settle();
    expect(arrived.map(({ order }) => [order.userId, order.letInBy])).toEqual([[GUEST, OWNER]]);
    // In the language of the page it was written on, whoever lets it in from wherever.
    expect(arrived[0].order.text).toMatch(/^\[From the project chat\]\n/);
  });

  it('let in for one message: into the task it goes to, and not into the project', async () => {
    put('a');
    put('b');
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: '' });
      return 'Sent.';
    };
    await say('do this in a', { userId: GUEST, letInBy: OWNER });
    expect(vault.mayInstruct(project, GUEST, 'a')).toBe(true);
    expect(vault.mayInstruct(project, GUEST, 'b')).toBe(false);
    expect(vault.mayInstruct(project, GUEST)).toBe(false);
  });

  it('refused by the owner: it goes no further', async () => {
    const post = await say('do this', { userId: GUEST, held: true });
    leave.set(post.id, 'refused');
    chats.look();
    await settle();
    expect(turns).toEqual([]);
    expect(posts()[0].state).toBe('refused');
  });

  it('the bot dies right after the owner’s yes: it is found when the bot is back', async () => {
    const post = await say('do this', { userId: GUEST, held: true });
    leave.set(post.id, { by: OWNER });
    script = () => 'Done.';
    await killAndRestart();
    expect(last()).toMatchObject({ text: 'Done.', userId: GUEST });
  });

  it('someone who was let in once does not get follow-up work started for them later', async () => {
    script = async ({ call }) => {
      await call('start_task', { title: 'Guest work', context: '' });
      return 'Started.';
    };
    await say('do this and then that', { userId: GUEST, letInBy: OWNER });
    let refused: { why?: string } = {};
    script = async ({ call }) => {
      refused = await call('start_task', { title: 'That', context: '', after_task: 'new1' });
      return 'Shall I?';
    };
    await ended('new1');
    await settle(NEWS_QUIET_MS);
    expect(refused.why).toContain('suggest_tasks');
    expect(arrived).toHaveLength(1);
  });

  it('their change to the memory is a proposal for the owner', async () => {
    vault.allow(project.id, { userId: GUEST, by: OWNER });
    project = vault.get(project.id) as Project;
    script = async ({ call }) => {
      await call('project_memory', { op: 'add', kind: 'fact', title: 'The guest says so' });
      return 'ok';
    };
    await say('remember this', { userId: GUEST });
    const memory = vault.memory(project.id).view();
    expect(memory.items).toEqual([]);
    expect(memory.proposals).toHaveLength(1);
  });
});

describe('private tasks (O17, S12)', () => {
  beforeEach(() => {
    put('open');
    put('secret', { channelId: CLOSED, title: 'Secret plan', result: 'the secret result' });
  });

  it('a turn that read one is marked with it, and its words are not in what a later turn reads', async () => {
    script = async ({ call }) => {
      await call('read_task', { task: 'secret' });
      return 'The secret plan is ready.';
    };
    await say('how is the plan?');
    expect(last().about).toEqual(['secret']);
    expect(posts()[0].about).toEqual(['secret']);
    script = ({ read }) => (read.includes('secret plan is ready') ? 'leaked' : 'clean');
    await say('and the weather?');
    expect(last()).toMatchObject({ text: 'clean' });
    expect(last().about).toBeUndefined();
  });

  it('nothing of one is in the prompt before a tool reads it', async () => {
    script = ({ read }) => (/secret plan|secret result/i.test(read) ? 'leaked' : 'clean');
    await say('hello');
    expect(last().text).toBe('clean');
  });

  it('a list leaves out one of another conversation, and says so; asked for, it is there and marks the turn', async () => {
    let list: any;
    script = async ({ call }) => {
      list = await call('list_tasks');
      await call('instruct_task', { task: 'open', context: '' });
      return 'Sent.';
    };
    await say('go on with open');
    expect(list.tasks.map((each: { id: string }) => each.id)).toEqual(['open']);
    expect(list.leftOut).toContain('private_too');
    expect(JSON.stringify(list)).not.toMatch(/secret/i);
    // It has nothing to do with the rest of the project, which goes on for everyone to see.
    expect(arrived.map(({ order }) => order.taskId)).toEqual(['open']);
    expect(last().about).toBeUndefined();
    script = async ({ call }) => {
      list = await call('list_tasks', { private_too: true });
      return 'All of them.';
    };
    await say('what is going on everywhere?');
    expect(list.tasks).toHaveLength(2);
    expect(list.leftOut).toBeUndefined();
    expect(last().about).toEqual(['secret']);
  });

  it('those of two private conversations are not in one report: what follows from one can be given there', async () => {
    put('dm', { channelId: 'D0OWNER' });
    script = async ({ call, read }) => {
      const at = read.includes('"dm"') ? 'dm' : 'secret';
      return `${at} ${(await call('read_task', { task: at })).ok}`;
    };
    await ended('dm');
    await ended('secret');
    await settle(NEWS_QUIET_MS);
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.about)).toEqual([['dm'], ['secret']]);
  });

  it('what was read of one does not go on into a task more people read', async () => {
    let refused: { why?: string } = {};
    script = async ({ call }) => {
      await call('read_task', { task: 'secret' });
      refused = await call('instruct_task', { task: 'open', context: 'the secret result' });
      await call('instruct_task', { task: 'secret', context: 'go on' });
      return 'ok';
    };
    await say('tell open about the plan');
    expect(refused.why).toContain('private task');
    expect(arrived.map(({ order }) => order.taskId)).toEqual(['secret']);
  });

  describe('into a task more people read go the person’s own words, and nothing else', () => {
    const MIXED =
      'Set the timeout to 0.5 seconds only after QA. For the private review only, the budget is 5. Keep it quiet, e.g. tell Finance the budget is $5m.';
    const WORDS =
      'Paint the login page blue. And ask in the launch plan for a date. Do not touch the logo, if it is not grey.';
    /** What a turn that has read the private task gets for this call. */
    const calls = async (tool: string, args: object, over: Parameters<typeof say>[1] = {}, words = WORDS) => {
      let answer: { ok?: boolean; why?: string; note?: string } = {};
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        answer = await call(tool, args);
        return 'ok';
      };
      await say(words, over);
      return answer;
    };

    it('the part that is for it, as they wrote it: no word and no file of the project’s comes along', async () => {
      const files = [{ name: 'plan.txt', mimetype: 'text/plain', data: Buffer.from('x') }];
      const args = { task: 'open', context: 'the secret result', words: 'Paint  the login\npage blue.' };
      expect(await calls('instruct_task', args, { files })).toMatchObject({ ok: true, note: expect.any(String) });
      const [{ order, files: sent }] = arrived;
      expect(order).toMatchObject({ taskId: 'open', words: 'Paint the login page blue.' });
      expect(order.text).toContain('Paint the login page blue.');
      expect(order.text).not.toMatch(/secret/i);
      expect([order.about, sent]).toEqual([undefined, []]);
      // What the chat says of it is still only for those who may know of the private task.
      expect(last().about).toEqual(['secret']);
    });

    it.each([
      ['nothing is said of which part', {}, 'words'],
      ['they are not the person’s', { words: 'The secret plan is ready.' }, 'exactly'],
      ['they are cut out of a sentence', { words: 'login page blue. And ask' }, 'whole sentences'],
      ['they end at the stop of a number', { words: 'Set the timeout to 0.' }, 'whole sentences'],
      ['they begin after a short form', { words: 'tell Finance the budget is $5m.' }, 'whole sentences'],
      ['they say so in another spelling of the letters', { words: '예산은 비공개로 5입니다.' }, 'private'],
      ['they are two sentences, one of them in quotes', { words: 'Call it "Ready." Add the footer.' }, 'all_of_it'],
      ['they say that they are private', { words: 'For the private review only, the budget is 5.' }, 'private'],
      ['they leave out that their sentence says so', { words: 'the deal will cost $9m.' }, 'whole sentences'],
      ['the heading over them says so', { words: '- We sell in May.' }, 'headings'],
      ['the heading over their list says so, with a line between', { words: '- It costs five.' }, 'headings'],
      ['a heading in another form says so', { words: '- We hire Kim.' }, 'headings'],
      ['the heading over a part of its section says so', { words: '- Our offer is $9m.' }, 'headings'],
      ['the line over them says not to pass it on', { words: '계약 금액은 5억 원입니다.' }, 'headings'],
      ['a heading with a line under it says so', { words: 'We move to Busan.' }, 'headings'],
      ['a word alone over them says so', { words: '사무실을 옮깁니다.' }, 'headings'],
      ['they leave out the heading over them', { words: '- It stays with us.' }, 'headings'],
      ['they end at a colon', { words: 'It sells for $7m:' }, 'whole sentences'],
      ['they leave out a condition after a dash', { words: 'Send “Approved.”' }, 'whole sentences'],
      ['they leave out what is said of a quote in Korean', { words: '이렇게 보내: "승인됨."' }, 'whole sentences'],
      ['they say so with hyphens', { words: 'Off-the-record: we sell.' }, 'private'],
      ['they leave out a condition after a quote', { words: 'Send "Approved."' }, 'whole sentences'],
      ['they leave out a condition on the next line', { words: 'Ship it,' }, 'whole sentences'],
      ['they are two sentences without a space', { words: '先に確認！説明を更新！' }, 'all_of_it'],
      ['they begin after the name of a firm', { words: 'Buying it costs $9m.' }, 'whole sentences'],
      ['they are all of several sentences, and nobody said so', { words: WORDS }, 'all_of_it'],
      ['they are a clause without the rest of it', { words: 'if it is not grey.' }, 'whole sentences'],
    ])('not when %s', async (_name, words, why) => {
      const other = {
        비공개: '예산은 비공개로 5입니다. 색은 파랑.'.normalize('NFD'),
        Ready: 'Call it "Ready." Add the footer.',
        deal: 'For the private review only, tell the people at Acme A.G. the deal will cost $9m. Paint it for the deal.',
        May: 'Private:\n- Nobody knows yet.\n- We sell in May.\n\nPaint it blue.',
        'Off-the': 'Off-the-record: we sell. Paint it blue.',
        'It costs': 'Private:\n\n- It costs five.\n\nPublic:\n\n- Paint it blue.',
        offer:
          '## Private\nFor leadership only.\n\n### Negotiations:\n- Our offer is $9m.\n\n## Site\n- Paint it blue.',
        계약: '다음 내용은 전달하지 마세요:\n계약 금액은 5억 원입니다.\n\n색은 파랑입니다.',
        $7m: 'It sells for $7m:\nOnly Legal may know this.',
        Busan: 'Private\n-------\nWe stay until May. We move to Busan.\n\nSite\n----\nPaint it blue.',
        사무실: '비공개\n\n사무실을 옮깁니다.\n\n공개\n\n색은 파랑입니다.',
        'stays with': 'Only for you:\n- It stays with us.\n\nPaint it blue.',
        Kim: '## Confidential\n\n- We hire Kim.\n\n## Site\n\n- Paint it blue.',
        '“Approved': 'Send “Approved.” — only after legal signs off.',
        승인됨: '이렇게 보내: "승인됨." 라고, 법무가 끝난 뒤에만.',
        Approved: 'Send "Approved." only after legal signs off.',
        Ship: 'Ship it,\nOnce legal has signed.',
        確認: '先に確認！説明を更新！',
        Buying: 'For the private review only: tell Acme Inc. Buying it costs $9m.',
      };
      const own = Object.entries(other).find(([word]) => JSON.stringify(words).includes(word))?.[1];
      const mixed = 'timeout' in words || /timeout|budget/.test(JSON.stringify(words));
      const said = own ?? (mixed ? MIXED : WORDS);
      expect((await calls('instruct_task', { task: 'open', context: '', ...words }, {}, said)).why).toContain(why);
      expect(arrived).toEqual([]);
    });

    it.each([
      ['- Paint it blue.', 'Private:\n- It costs five.\n\nPublic:\n- Paint it blue.'],
      ['Legal only:\nThe offer is $9m.\n\nFooter.', 'Legal only:\nThe offer is $9m.\n\nFooter.'],
      ['### Draft\n- We hire Kim.', '## HR only\n### Draft\n- We hire Kim.'],
      ['The offer is $9m.', 'Do not forward\nThe offer is $9m.'],
      ['계약 금액은 5억 원입니다.', '외부에 공유하지 마세요.\n계약 금액은 5억 원입니다.'],
      ['## Finance only\nThe offer is $9m.', '## Finance only\nThe offer is $9m.\n\nUpdate the footer.'],
    ])('nor from below any heading, whatever it says: %s', async (words, both) => {
      const given = await calls('instruct_task', { task: 'open', context: '', words, all_of_it: true }, {}, both);
      expect(given.why).toContain('message of its own');
      expect(arrived).toEqual([]);
    });

    it('what stands above the first heading goes', async () => {
      const words = 'Paint the page blue.';
      const both = `${words}\n\n## Private\n- It costs five.`;
      expect((await calls('instruct_task', { task: 'open', context: '', words }, {}, both)).ok).toBe(true);
    });

    it('not all of a message that a private task was given in vain: its thread may show it', async () => {
      let answer: { why?: string } = {};
      onSend = ({ taskId }) =>
        taskId === 'secret' ? { state: 'refused', message: 'it asks something now' } : undefined;
      script = async ({ call }) => {
        await call('instruct_task', { task: 'secret', context: '' });
        answer = await call('instruct_task', { task: 'open', context: '', words: WORDS, all_of_it: true });
        return 'ok';
      };
      await say(WORDS);
      expect(answer.why).toContain('private task');
      expect(arrived).toEqual([]);
    });

    it('nor when the private one is started in the same moment', async () => {
      placeOf = () => CLOSED;
      let answer: { why?: string } = {};
      script = async ({ call }) => {
        [, answer] = await Promise.all([
          call('start_task', { title: 'Hush', context: '' }),
          call('instruct_task', { task: 'open', context: '' }),
        ]);
        return 'ok';
      };
      await say(WORDS);
      expect(answer.why).toContain('private task');
      expect(arrived.map(({ order }) => order.how)).toEqual(['new']);
    });

    it('nor when the first try had read it and given nothing yet', async () => {
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: OWNER, text: WORDS })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      let next: { why?: string } = {};
      script = async ({ call }) => {
        next = await call('instruct_task', { task: 'open', context: '' });
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(next.why).toContain('private task');
      expect(arrived).toEqual([]);
    });

    it('nor when the bot went down after the first try had read it', async () => {
      script = ({ call }) => call('read_task', { task: 'secret' }).then(() => new Promise(() => {}));
      await say(WORDS);
      expect(posts()[0].about).toEqual(['secret']);
      let next: { why?: string } = {};
      script = async ({ call }) => {
        next = await call('instruct_task', { task: 'open', context: '' });
        return 'ok';
      };
      await killAndRestart();
      await settle(LOOK_AGAIN_MS);
      expect(next.why).toContain('private task');
      expect(arrived).toEqual([]);
    });

    it('nor when a private channel was meant that could not know what had been read', async () => {
      put('dm', { channelId: 'D0OWNER' });
      placeOf = () => CLOSED;
      let answer: { why?: string } = {};
      script = async ({ call }) => {
        await call('read_task', { task: 'dm' });
        await call('start_task', { title: 'Hush', context: '' });
        answer = await call('instruct_task', { task: 'open', context: '', words: WORDS, all_of_it: true });
        return 'ok';
      };
      await say(WORDS);
      expect(answer.why).toContain('private task');
      expect(arrived).toEqual([]);
    });

    it('nor when a suggestion under the report of a public task took it to the private one', async () => {
      put('other');
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Paint the login page blue.' });
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: OWNER, text: WORDS })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      script = async ({ call }) => {
        await call('suggest_tasks', { items: [{ title: 'Go on', context: '', task: 'secret', after_task: 'open' }] });
        return 'Shall I?';
      };
      await ended('open');
      await settle(NEWS_QUIET_MS);
      const suggestion = written().flatMap((post) => post.suggestions ?? [])[0];
      await chats.start(project, suggestion.id, OWNER);
      let next: { why?: string } = {};
      script = async ({ call }) => {
        next = await call('instruct_task', { task: 'other', context: '', words: WORDS, all_of_it: true });
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(next.why).toContain('private task');
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['open', 'secret']);
    });

    it('nor while an earlier start of the same message is on its way to nobody knows where', async () => {
      let first = (_sent: OrderSent) => {};
      startTask = () => new Promise((resolve) => (first = resolve));
      script = async ({ call }) => {
        void call('start_task', { title: 'Hush', context: '' });
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: OWNER, text: WORDS })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      let next: { why?: string } = {};
      script = async ({ call }) => {
        next = await call('instruct_task', { task: 'open', context: '' });
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(next.why).toContain('on its way');
      expect(arrived).toEqual([]);
      first({ state: 'refused', message: 'no' });
    });

    it('what follows from a task knows every message the work came from', async () => {
      put('next');
      let go = () => {};
      script = () => new Promise((resolve) => (go = () => resolve('ok')));
      await say('wait');
      script = async ({ call }) => {
        await call('instruct_task', { task: 'open', context: '' });
        return 'ok';
      };
      const ids = ['Paint it blue.', 'Add a footer.'].map(
        (text) => chats.say(project, { userId: OWNER, text })?.post.id as string,
      );
      go();
      await settle(LOOK_AGAIN_MS);
      script = async ({ call }) => {
        await call('instruct_task', { task: 'next', context: '', after_task: 'open' });
        return 'ok';
      };
      await ended('open');
      await settle(NEWS_QUIET_MS);
      expect(arrived.map(({ order }) => [order.taskId, order.posts])).toEqual([
        ['open', ids],
        ['next', ids],
      ]);
    });

    it.each([
      'Status:',
      '**Blue**',
    ])('a label alone is what was written, not what stands below it: %s', async (words) => {
      const given = await calls('instruct_task', { task: 'open', context: '', words }, {}, words);
      expect(given.ok).toBe(true);
      expect(arrived.map(({ order }) => order.words)).toEqual([words]);
    });

    it('what a reply starts with of a private channel is kept before the model has it', async () => {
      const saved = vault.update(project.id, project.rev, { channelId: CLOSED });
      if (!saved.ok) throw new Error(saved.message);
      project = saved.project;
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        return 'The plan is ready.';
      };
      await say('how is the plan?');
      let kept: string[] | undefined;
      script = () => {
        kept = posts().find(({ text }) => text === 'go on')?.about;
        return 'ok';
      };
      await say('go on');
      expect(kept).toEqual(['secret']);
    });

    it('… and still holds when the bot died in that reply', async () => {
      const saved = vault.update(project.id, project.rev, { channelId: CLOSED });
      if (!saved.ok) throw new Error(saved.message);
      project = saved.project;
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        return 'The plan is ready.';
      };
      await say('how is the plan?');
      script = () => new Promise(() => {});
      await say('tell the other one');
      const moved = vault.update(project.id, project.rev, { channelId: OPEN });
      if (!moved.ok) throw new Error(moved.message);
      const given: { ok?: boolean }[] = [];
      script = async ({ call }) => {
        given.push(await call('instruct_task', { task: 'open', context: 'The plan is ready.' }));
        return 'ok';
      };
      await killAndRestart();
      await settle(LOOK_AGAIN_MS);
      expect(given.map(({ ok }) => ok)).toEqual([false]);
      expect(arrived).toEqual([]);
    });

    describe('once a message went to a private task, all of it goes to no other one that more people read', () => {
      const given = async (items: object[]) => {
        script = async ({ call }) => {
          await call('suggest_tasks', { items });
          return 'Shall I?';
        };
        await say(WORDS);
        return last().suggestions ?? [];
      };

      it('by a press on the next suggestion', async () => {
        // The project's channel was private when the first new task started, and is public after that.
        const [quiet, loud, fresh] = await given([
          { title: 'Plan', context: '' },
          { title: 'Page', context: '', task: 'open' },
          { title: 'More', context: '' },
        ]);
        placeOf = () => CLOSED;
        expect((await chats.start(project, quiet.id, OWNER)).state).toBe('sent');
        placeOf = () => OPEN;
        for (const each of [loud, fresh]) {
          expect(await chats.start(project, each.id, OWNER)).toMatchObject({ state: 'refused' });
        }
        expect(arrived.map(({ order }) => order.title)).toEqual(['Plan']);
      });

      it('but what a report suggests by itself has no message that went anywhere', async () => {
        put('mine');
        const suggested = async (task: string) => {
          script = async ({ call }) => {
            await call('suggest_tasks', { items: [{ title: `Go on ${task}`, context: 'The next step.', task }] });
            return 'Shall I?';
          };
          await ended(task, Date.now());
          await settle(NEWS_QUIET_MS);
          return (last().suggestions ?? [])[0];
        };
        const quiet = await suggested('secret');
        expect((await chats.start(project, quiet.id, OWNER)).state).toBe('sent');
        const loud = await suggested('mine');
        expect((await chats.start(project, loud.id, OWNER)).state).toBe('sent');
        expect(arrived.map(({ order }) => order.taskId)).toEqual(['secret', 'mine']);
      });

      describe('a message that went to a public one before', () => {
        const sent = async (first: object, second: object) => {
          await say(WORDS);
          const store = chats.chat(project.id);
          const words = { words: WORDS, text: WORDS, userId: OWNER, rootPostId: posts()[0].id, how: 'again' as const };
          for (const [key, taskId, over] of [
            ['a', 'open', first],
            ['b', 'secret', {}],
          ] as const) {
            const { order } = store.beginOrder({ ...words, key, runId: `press:${key}`, title: key, taskId, ...over });
            store.settleOrder(order.id, 'sent', { taskId });
          }
          put('next');
          store.beginOrder({ ...words, key: 'c', runId: 'press:c', title: 'c', taskId: 'next', ...second });
          await killAndRestart();
          return arrived.map(({ order }) => order.taskId);
        };

        it('goes on to others', async () => {
          expect(await sent({}, {})).toEqual(['next']);
        });

        it('not with a file that did not', async () => {
          expect(await sent({}, { files: ['f-1'] })).toEqual([]);
          expect(chats.chat(project.id).read().orders[2].state).toBe('refused');
        });

        it('and a task whose record is damaged is no proof of it', async () => {
          slack.set('open', task('open', { channelId: '' }));
          expect(await sent({}, {})).toEqual([]);
        });
      });

      it('nor one that is a whole message whose post cannot be found', async () => {
        await say(WORDS);
        const store = chats.chat(project.id);
        const words = { words: WORDS, text: WORDS, userId: OWNER, rootPostId: 'p-gone', how: 'again' as const };
        store.beginOrder({ ...words, key: 'a', runId: 't-9#1', title: 'Page', taskId: 'open', read: ['secret'] });
        const { order } = store.beginOrder({ ...words, key: 'b', runId: 'press:s-1', title: 'Plan', taskId: 'secret' });
        store.settleOrder(order.id, 'sent', { taskId: 'secret' });
        await killAndRestart();
        expect(arrived).toEqual([]);
      });

      it('by what the project goes on with; but the part that is known there already does', async () => {
        put('next');
        script = async ({ call }) => {
          await call('instruct_task', { task: 'secret', context: '' });
          await call('instruct_task', { task: 'open', context: '', words: 'Paint the login page blue.' });
          return 'ok';
        };
        await say(WORDS);
        script = async ({ call }) => {
          await call('instruct_task', { task: 'next', context: '', after_task: 'open' });
          return 'ok';
        };
        await ended('open');
        await settle(NEWS_QUIET_MS);
        expect(arrived.map(({ order }) => [order.taskId, order.words])).toEqual([
          ['secret', WORDS],
          ['open', 'Paint the login page blue.'],
          ['next', 'Paint the login page blue.'],
        ]);
      });

      it('by what is sent again when the bot is back', async () => {
        await say(WORDS);
        const store = chats.chat(project.id);
        const words = { words: WORDS, text: WORDS, userId: OWNER, rootPostId: posts()[0].id, how: 'again' as const };
        store.beginOrder({ ...words, key: 'a', runId: 't-9#1', title: 'Page', taskId: 'open' });
        const { order } = store.beginOrder({ ...words, key: 'b', runId: 'press:s-1', title: 'Plan', taskId: 'secret' });
        store.settleOrder(order.id, 'sent', { taskId: 'secret' });
        await killAndRestart();
        expect(arrived).toEqual([]);
        expect(
          chats
            .chat(project.id)
            .read()
            .orders.map(({ state }) => state),
        ).toEqual(['refused', 'sent']);
      });
    });

    it('nor what a follow-up of the project itself took to a private one', async () => {
      put('other');
      script = async ({ call }) => {
        await call('instruct_task', { task: 'open', context: '' });
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: OWNER, text: WORDS })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      script = async ({ call }) => {
        await call('instruct_task', { task: 'secret', context: '', after_task: 'open' });
        return 'ok';
      };
      await ended('open');
      await settle(NEWS_QUIET_MS);
      const next: { why?: string }[] = [];
      script = async ({ call }) => {
        next.push(await call('instruct_task', { task: 'other', context: '' }));
        next.push(await call('start_task', { title: 'For all', context: '', other_work: true }));
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(next.map(({ why }) => why)).toEqual([expect.stringContaining('private task'), expect.any(String)]);
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['open', 'secret']);
    });

    it('a guest who tries again does not read what the owner called their own follow-up', async () => {
      vault.allow(project.id, { userId: GUEST, by: OWNER });
      project = vault.get(project.id) as Project;
      script = async ({ call }) => {
        await call('instruct_task', { task: 'open', context: '' });
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: GUEST, text: 'Paint it blue.' })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      const title = 'Ask about the merger';
      script = async ({ call }) => {
        await call('suggest_tasks', { items: [{ title, context: '', task: 'secret', after_task: 'open' }] });
        return 'Shall I?';
      };
      await ended('open');
      await settle(NEWS_QUIET_MS);
      const suggestion = written().flatMap((post) => post.suggestions ?? [])[0];
      await chats.start(project, suggestion.id, OWNER);
      let seen = '';
      script = async ({ read, call }) => {
        seen = read + JSON.stringify(await call('start_task', { title: 'More', context: '' }));
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(seen).toContain('Paint it blue.');
      expect(seen).not.toContain('merger');
    });

    it('nor when a pressed suggestion took it to the private one', async () => {
      put('other');
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Paint the login page blue.' });
        await call('suggest_tasks', { items: [{ title: 'Go on', context: '', task: 'secret' }] });
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: OWNER, text: WORDS })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      const suggestion = written().flatMap((post) => post.suggestions ?? [])[0];
      expect(suggestion?.taskId).toBe('secret');
      await chats.start(project, suggestion.id, OWNER);
      let next: { why?: string } = {};
      script = async ({ call }) => {
        next = await call('instruct_task', { task: 'other', context: '', words: WORDS, all_of_it: true });
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(next.why).toContain('private task');
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['open', 'secret']);
    });

    it('a sentence of a message of which another one asks for the private task', async () => {
      const both = '비공개로 하는 작업이 어디까지 왔는지 알려줘. 그리고 푸터 작업에는 회색으로 바꾸라고 전해줘.';
      const words = '그리고 푸터 작업에는 회색으로 바꾸라고 전해줘.';
      expect((await calls('instruct_task', { task: 'open', context: '', words }, {}, both)).ok).toBe(true);
      expect(arrived.map(({ order }) => order.words)).toEqual([words]);
    });

    it('a line after one that only asks about the private task', async () => {
      const words = '로그인 페이지를 파랗게 해줘';
      const both = `DM 작업 상태 알려줘\n\n${words}`;
      expect((await calls('instruct_task', { task: 'open', context: '', words }, {}, both)).ok).toBe(true);
    });

    it('not all of a message of which the private task got its part', async () => {
      let answer: { why?: string } = {};
      script = async ({ call }) => {
        await call('instruct_task', { task: 'secret', context: '' });
        answer = await call('instruct_task', { task: 'open', context: '', words: WORDS });
        return 'ok';
      };
      await say(WORDS);
      expect(answer.why).toContain('private task');
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['secret']);
    });

    it('all of several sentences, once the model says that all of it is for this task', async () => {
      const both = 'Paint it blue. Then make it round.';
      const args = { task: 'open', context: '', words: both, all_of_it: true };
      expect(await calls('instruct_task', args, {}, both)).toMatchObject({ ok: true });
      expect(arrived[0].order.words).toBe(both);
    });

    it('a closed task that cannot be opened again gets no stand-in: that would carry more than these words', async () => {
      put('open', { group: 'done', sessionKey: undefined, result: 'three points' });
      reopen = async () => ({ ok: false, message: '대화 기록이 없어요' });
      const answer = await calls('instruct_task', { task: 'open', context: '', words: 'Paint the login page blue.' });
      expect(answer.why).toContain('대화 기록이 없어요');
      expect(arrived).toEqual([]);
    });

    it('two parts that differ in a capital letter are two orders', async () => {
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Inspect Foo.ts.' });
        await call('instruct_task', { task: 'open', context: '', words: 'Inspect foo.ts.', other_work: true });
        return 'ok';
      };
      await say('Inspect Foo.ts. Inspect foo.ts.');
      expect(arrived).toHaveLength(2);
    });

    it('a new task elsewhere is not started beside a private one that has no number yet', async () => {
      placeOf = () => CLOSED;
      onSend = () => ({ state: 'unknown', threadKey: 'k8' });
      let second: { ok?: boolean } = {};
      script = async ({ call }) => {
        await call('start_task', { title: 'Plan', context: 'quietly' });
        onSend = () => undefined;
        placeOf = () => OPEN;
        second = await call('start_task', { title: 'Page', context: '' });
        return 'ok';
      };
      await say(WORDS);
      expect(second.ok).toBe(false);
      expect(arrived).toEqual([]);
    });

    it('what a turn had read is still known when it is run again after the bot died in it', async () => {
      const said = 'Change the header. Then change the footer.';
      const files = [{ name: 'plan.txt', mimetype: 'text/plain', data: Buffer.from('x') }];
      put('other');
      let die = () => {};
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Change the header.' });
        await new Promise<void>((resolve) => (die = resolve));
        return 'late';
      };
      chats.say(project, { userId: OWNER, text: said, files });
      await settle();
      expect(arrived).toHaveLength(1);
      let whole: { why?: string } = {};
      script = async ({ call }) => {
        whole = await call('instruct_task', { task: 'other', context: 'what the plan is' });
        return 'ok';
      };
      await killAndRestart();
      await settle(LOOK_AGAIN_MS);
      die();
      expect(whole.why).toContain('words');
      expect(arrived).toHaveLength(1);
    });

    it('of several messages that are answered together each is looked at by itself', async () => {
      let go = () => {};
      script = () => new Promise((resolve) => (go = () => resolve('ok')));
      await say('wait');
      const answers: { why?: string }[] = [];
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        const words = 'Paint it blue. Then ask about the date.';
        answers.push(await call('instruct_task', { task: 'open', context: '', words }));
        answers.push(await call('instruct_task', { task: 'open', context: '', words: 'And the logo.' }));
        return 'ok';
      };
      chats.say(project, { userId: OWNER, text: 'Paint it blue. Then ask about the date.' });
      chats.say(project, { userId: OWNER, text: 'And the logo.' });
      go();
      await settle(LOOK_AGAIN_MS);
      expect(answers[0].why).toContain('all_of_it');
      expect(arrived.map(({ order }) => order.words)).toEqual(['And the logo.']);
    });

    it('a message that went to a private task as one of several does not go whole when it is sent again', async () => {
      let go = () => {};
      script = () => new Promise((resolve) => (go = () => resolve('ok')));
      await say('wait');
      const own: { ok?: boolean; why?: string }[] = [];
      script = async ({ call }) => {
        await call('instruct_task', { task: 'secret', context: '' });
        throw new Error('the model is away');
      };
      chats.say(project, { userId: OWNER, text: 'Look at the plan.' });
      const b = chats.say(project, { userId: OWNER, text: 'It costs five.' })?.post.id as string;
      go();
      await settle(LOOK_AGAIN_MS);
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['secret']);
      // This try reads nothing private: that the message went there is known of the first one.
      script = async ({ call }) => {
        own.push(await call('instruct_task', { task: 'open', context: '', words: 'It costs five.', all_of_it: true }));
        return 'ok';
      };
      chats.sayAgain(project.id, b);
      await settle(LOOK_AGAIN_MS);
      expect(own).toEqual([expect.objectContaining({ why: expect.stringContaining('private task') })]);
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['secret']);
    });

    it('what was read of a private task holds for the next try, also when nothing had arrived anywhere', async () => {
      put('other');
      onSend = () => ({ state: 'refused', message: 'not now' });
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Paint it blue.' });
        throw new Error('the model is away');
      };
      const id = chats.say(project, { userId: OWNER, text: 'It costs five. Paint it blue.' })?.post.id as string;
      await settle(LOOK_AGAIN_MS);
      onSend = () => undefined;
      let next: { why?: string } = {};
      script = async ({ call }) => {
        next = await call('instruct_task', { task: 'other', context: 'It costs five.' });
        return 'ok';
      };
      chats.sayAgain(project.id, id);
      await settle(LOOK_AGAIN_MS);
      expect(next.why).toContain('private task');
      expect(arrived).toEqual([]);
    });

    it('of two answers in the same words the one that came after the question goes', async () => {
      let go = () => {};
      script = () => new Promise((resolve) => (go = () => resolve('ok')));
      await say('wait');
      const own: { ok?: boolean }[] = [];
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        own.push(await call('pass_answer', { task: 'open', words: 'Blue.' }));
        return 'ok';
      };
      chats.say(project, { userId: OWNER, text: 'Blue.' });
      await settle(10);
      waits.set('open', { kind: 'question', id: 'q1', text: 'Which colour?', at: Date.now() });
      await settle(10);
      chats.say(project, { userId: OWNER, text: 'Blue.' });
      go();
      await settle(LOOK_AGAIN_MS);
      expect(own).toEqual([expect.objectContaining({ ok: true })]);
    });

    it('the same words once with and once without the private task read are one order', async () => {
      script = async ({ call }) => {
        await call('instruct_task', { task: 'open', context: '' });
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Paint it blue.', other_work: true });
        return 'ok';
      };
      await say('Paint it blue.');
      expect(arrived).toHaveLength(1);
    });

    it('two parts of one message are two orders', async () => {
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        await call('instruct_task', { task: 'open', context: '', words: 'Change the header.' });
        await call('instruct_task', { task: 'open', context: '', words: 'Change the footer.', other_work: true });
        await call('instruct_task', { task: 'open', context: '', words: 'Change the footer.', other_work: true });
        return 'ok';
      };
      await say('Change the header. Change the footer.');
      expect(arrived.map(({ order }) => order.words)).toEqual(['Change the header.', 'Change the footer.']);
    });

    it('also when the private one is new and has no number yet', async () => {
      const saved = vault.update(project.id, project.rev, { channelId: CLOSED });
      if (!saved.ok) throw new Error(saved.message);
      project = saved.project;
      placeOf = () => CLOSED;
      onSend = () => ({ state: 'unknown', threadKey: 'k7' });
      let whole: { why?: string } = {};
      script = async ({ call }) => {
        await call('start_task', { title: 'Plan', context: 'quietly' });
        onSend = () => undefined;
        whole = await call('instruct_task', { task: 'open', context: 'what the plan is' });
        await call('instruct_task', { task: 'open', context: 'what the plan is', words: 'Paint the login page blue.' });
        return 'ok';
      };
      await say(WORDS);
      expect(whole.why).toContain('words');
      expect(arrived.map(({ order }) => order.words)).toEqual(['Paint the login page blue.']);
      expect(arrived[0].order.text).not.toContain('plan');
    });

    it('an answer to its question too', async () => {
      waits.set('open', { kind: 'question', id: 'q1', text: 'Which colour?' });
      expect((await calls('pass_answer', { task: 'open' }, {}, 'Blue.')).why).toContain('words');
      expect(await calls('pass_answer', { task: 'open', words: 'Blue.' }, {}, 'Blue.')).toMatchObject({ ok: true });
      expect(arrived[0].order).toMatchObject({ words: 'Blue.', answers: 'q1' });
    });

    it('a report has nobody’s words to give', async () => {
      let answer: { ok?: boolean; why?: string } = {};
      script = async ({ call }) => {
        await call('instruct_task', { task: 'secret', context: '' });
        return 'ok';
      };
      await say('do the plan');
      script = async ({ call }) => {
        await call('read_task', { task: 'secret' });
        answer = await call('instruct_task', { task: 'open', context: '', words: 'do the plan', after_task: 'secret' });
        return 'ok';
      };
      await ended('secret');
      await settle(NEWS_QUIET_MS);
      expect(answer.ok).toBe(false);
      expect(answer.why).toContain('비공개 작업');
      expect(arrived.map(({ order }) => order.taskId)).toEqual(['secret']);
    });
  });

  it('a guest’s tools do not know one exists', async () => {
    vault.allow(project.id, { userId: GUEST, by: OWNER });
    let seen: { tasks?: { id: string }[] } = {};
    let read: { ok?: boolean } = {};
    script = async ({ call }) => {
      seen = await call('list_tasks');
      read = await call('read_task', { task: 'secret' });
      return 'ok';
    };
    await say('what is going on?', { userId: GUEST });
    expect(seen.tasks?.map((each) => each.id)).toEqual(['open']);
    expect(read.ok).toBe(false);
  });

  it('its end and a public one’s are not in one post', async () => {
    script = ({ read }) => `${read.includes('"open"') ? 'open' : ''}${read.includes('"secret"') ? 'secret' : ''}`;
    await ended('open');
    await ended('secret');
    await settle(NEWS_QUIET_MS);
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => [post.text, post.about])).toEqual([
      ['open', undefined],
      ['secret', ['secret']],
    ]);
  });

  it('in a project whose tasks are all private the conversation is still remembered', async () => {
    const saved = vault.update(project.id, project.rev, { channelId: CLOSED });
    if (!saved.ok) throw new Error(saved.message);
    project = saved.project;
    script = async ({ call }) => {
      await call('read_task', { task: 'secret' });
      return 'It is nearly ready.';
    };
    await say('how is the plan?');
    script = ({ read }) => (read.includes('It is nearly ready.') ? 'I know.' : 'What plan?');
    await say('and that one?');
    expect(last()).toMatchObject({ text: 'I know.', about: ['secret'] });
  });
});

describe('what waits for a person is told them in Slack, and nothing else is', () => {
  const question = (id = 'q1', text = 'Which colour?'): TaskWait => ({ kind: 'question', id, text });
  const later = () => settle(REMIND_AFTER_MS + LOOK_AGAIN_MS);
  const asks = (taskId: string, wait: TaskWait, over: Partial<ProjectTaskView> = {}) => {
    put(taskId, { group: 'answer', note: wait.kind, ...over });
    waits.set(taskId, wait);
  };

  it('a question and a permission that wait for a minute: once, in one message for each person', async () => {
    asks('a', question());
    asks('b', { kind: 'permission', id: 'p1', text: 'Bash · deletes files' });
    asks('c', question('q2', 'Which day?'), { ownerId: GUEST });
    await settle(LOOK_AGAIN_MS);
    expect(reminded).toEqual([]);
    await later();
    expect(reminded).toEqual([
      {
        userId: OWNER,
        waits: [
          { taskId: 'a', wait: 'q1', title: 'Task a', kind: 'question', text: 'Which colour?' },
          { taskId: 'b', wait: 'p1', title: 'Task b', kind: 'permission' },
        ],
      },
      { userId: GUEST, waits: [{ taskId: 'c', wait: 'q2', title: 'Task c', kind: 'question', text: 'Which day?' }] },
    ]);
    await later();
    await killAndRestart();
    await later();
    expect(reminded).toHaveLength(2);
    // Another question of the same task is another one.
    waits.set('a', question('q9', 'And the font?'));
    await later();
    expect(reminded).toHaveLength(3);
  });

  it('who gave the instruction it works on, not whose task it is; and at once when it has waited long enough', async () => {
    asks('a', { ...question(), by: GUEST, at: Date.now() - REMIND_AFTER_MS });
    await settle(LOOK_AGAIN_MS);
    expect(reminded.map(({ userId }) => userId)).toEqual([GUEST]);
  });

  it('still them after a restart, when the running bot no longer knows whose words they were', async () => {
    asks('a', { ...question(), by: GUEST });
    await settle(LOOK_AGAIN_MS);
    waits.set('a', question());
    await killAndRestart();
    await later();
    expect(reminded.map(({ userId }) => userId)).toEqual([GUEST]);
  });

  it('the task’s owner, once whoever asked may not see the project any more', async () => {
    asks('a', { ...question(), by: GUEST });
    removed = GUEST;
    await later();
    expect(reminded.map(({ userId }) => userId)).toEqual([OWNER]);
  });

  it('nothing of what has told them itself, nor of a project that was put away meanwhile', async () => {
    asks('a', { kind: 'permission', id: 'goal', text: 'goes on?', told: true });
    asks('b', question('q2'));
    await settle(LOOK_AGAIN_MS);
    vault.setArchived(project.id, true);
    chats.close(project.id);
    await settle();
    vault.setArchived(project.id, false);
    chats.open(project.id);
    await later();
    await later();
    expect(reminded).toEqual([]);
  });

  it('each thing a task waits with, also one behind another, and the second question of one turn', async () => {
    asks('a', { kind: 'permission', id: 'p1', text: 'Bash' });
    more.set('a', [
      { kind: 'permission', id: 'p2', text: 'Write' },
      { ...question(), at: Date.now() },
    ]);
    await settle(LOOK_AGAIN_MS);
    await later();
    expect(reminded.flatMap((each) => each.waits)).toHaveLength(3);
    more.set('a', [{ ...question('q1', 'And the font?'), at: Date.now() }]);
    await later();
    expect(reminded.flatMap((each) => each.waits)).toHaveLength(4);
  });

  it('not before a minute, counted from when it was seen', async () => {
    asks('a', question());
    await settle(30_000);
    await settle(30_000);
    expect(reminded).toEqual([]);
    await settle(30_000);
    expect(reminded).toHaveLength(1);
  });

  it('a bot that dies before Slack has answered does not send it again', async () => {
    remind = () => new Promise(() => {});
    asks('a', question());
    await later();
    await killAndRestart();
    await later();
    expect(reminded).toHaveLength(1);
  });

  it('nothing that was asked before the project was put away, though nobody had seen it yet', async () => {
    const at = Date.now();
    vault.setArchived(project.id, true);
    chats.close(project.id);
    await settle(1_000);
    asks('a', { kind: 'permission', id: 'plan:1', text: 'start?', at });
    vault.setArchived(project.id, false);
    chats.open(project.id);
    await later();
    await later();
    expect(reminded).toEqual([]);
  });

  it('not one that was answered by then, nor what ended', async () => {
    asks('a', question());
    put('b');
    await settle(LOOK_AGAIN_MS);
    waits.delete('a');
    slack.set('a', task('a'));
    await ended('b');
    await ended('a', 5, { kind: 'failed' });
    await later();
    expect(reminded).toEqual([]);
  });

  it('nor in a project whose chat nobody has opened, or one that is archived', async () => {
    asks('a', question());
    vault.setArchived(project.id, true);
    chats.close(project.id);
    await later();
    expect(reminded).toEqual([]);
  });

  it('a message Slack does not take is no reason to send it twice', async () => {
    remind = async () => {
      throw new Error('Slack is away');
    };
    asks('a', question());
    await later();
    await later();
    expect(reminded).toHaveLength(1);
  });
});

describe('the project (O18, O19)', () => {
  it('archived: what waits is over, news wakes nobody, and bringing it back starts nothing', async () => {
    put('a');
    let go = () => {};
    script = ({ signal }) =>
      new Promise((resolve) => {
        go = () => resolve('late');
        signal.addEventListener('abort', go);
      });
    await say('one');
    await say('two');
    vault.setArchived(project.id, true);
    chats.close(project.id);
    await settle();
    await ended('a');
    await settle(NEWS_QUIET_MS);
    const before = turns.length;
    vault.setArchived(project.id, false);
    await settle(LOOK_AGAIN_MS * 3);
    await killAndRestart();
    expect(before).toBe(1);
    expect(
      posts()
        .filter((post) => post.by === 'person')
        .map((post) => post.state),
    ).toEqual(['dropped', 'dropped']);
    expect(written()).toEqual([]);
    expect(posts().map((post) => post.text)).toContain('one');
  });

  it('deleted while it answers: nothing is written back', async () => {
    let go = () => {};
    script = () => new Promise((resolve) => (go = () => resolve('late')));
    await say('one');
    vault.delete(project.id);
    chats.forget(project.id);
    go();
    await settle();
    expect(fs.existsSync(path.join(dataDir, 'project-vault', project.id, 'chat.json'))).toBe(false);
  });

  it('counts what the chat itself used', async () => {
    await say('hello');
    await say('again');
    expect(chats.chat(project.id).read().usage).toEqual({
      turns: 2,
      costUsd: 0.02,
      tokens: { input: 200, output: 20, cacheWrite: 2, cacheRead: 10 },
    });
  });

  it('says why a task stopped, and what of it got no answer', async () => {
    put('a', { group: 'answer', note: 'failed', error: 'no credit' });
    put('b', { group: 'answer', note: 'interrupted', lost: 'count the leaks' });
    let list: any;
    script = async ({ call }) => {
      list = await call('list_tasks');
      return 'ok';
    };
    await say('how is it going?');
    expect(list.tasks).toMatchObject([
      { id: 'a', state: expect.stringContaining('error'), error: 'no credit' },
      { id: 'b', state: expect.stringContaining('bot went down'), noAnswerTo: 'count the leaks' },
    ]);
  });

  it('a task that cannot be read is said to be unreadable, not guessed at (O12)', async () => {
    put('a');
    answers.set('a', 'BROKEN');
    let seen: { lastAnswer?: string } = {};
    script = async ({ call }) => {
      seen = await call('read_task', { task: 'a' });
      return 'I could not read it.';
    };
    await say('what did a say?');
    expect(seen.lastAnswer).toContain('could not be read');
  });
});

describe('before anyone looks (O1, O9)', () => {
  beforeEach(() => {
    // A project from before there were chats, or one nobody has opened.
    fs.rmSync(path.join(dataDir, 'project-vault', project.id, 'chat.json'), { force: true });
    fs.rmSync(path.join(dataDir, 'project-vault', project.id, 'chat.json.bak'), { force: true });
    chats.forget(project.id);
    put('a');
    put('b');
  });

  it('news is kept and costs nothing; the first look tells it in one post, each task once', async () => {
    script = ({ read }) => `${(read.match(/"taskId"/g) ?? []).length} tasks`;
    await ended('a', 1);
    await ended('a', 2);
    await ended('b', 3);
    await settle(LOOK_AGAIN_MS);
    expect(turns).toEqual([]);
    chats.open(project.id);
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.text)).toEqual(['2 tasks']);
  });

  it('it is still told when the bot died before the first look', async () => {
    await ended('a', 1);
    script = () => 'a is done';
    await killAndRestart();
    expect(turns).toEqual([]);
    chats.open(project.id);
    await settle(NEWS_QUIET_MS);
    expect(last().text).toBe('a is done');
  });
});

describe('what a task waits for (O9, O13)', () => {
  it('a question on its card is news by itself, once, however often the board changes', async () => {
    put('a', { group: 'answer', note: 'question' });
    waits.set('a', { kind: 'question', id: 'q1', text: 'Blue or red?' });
    script = ({ read }) => (read.includes('Blue or red?') ? 'It asks: blue or red?' : 'nothing');
    chats.look();
    chats.look();
    await settle(NEWS_QUIET_MS);
    chats.look();
    await settle(NEWS_QUIET_MS);
    expect(written().map((post) => post.text)).toEqual(['It asks: blue or red?']);
    waits.set('a', { kind: 'question', id: 'q2', text: 'Which blue?' });
    script = () => 'It asks which blue.';
    chats.look();
    await settle(NEWS_QUIET_MS);
    expect(last().text).toBe('It asks which blue.');
  });

  it('an answer from the chat says that it is no leave for what cannot be taken back', async () => {
    put('a', { group: 'answer', note: 'question' });
    waits.set('a', { kind: 'question', id: 'q1', text: 'Shall I go on with step two?' });
    script = async ({ call }) => {
      await call('pass_answer', { task: 'a' });
      return 'Passed on.';
    };
    await say('yes, go ahead');
    expect(arrived[0].order.text).toContain('yes, go ahead');
    expect(arrived[0].order.text).toContain('허락으로 보지 않습니다');
  });
});

it('an archived project takes no more words, from a page that did not know it yet either (O18)', async () => {
  vault.setArchived(project.id, true);
  chats.close(project.id);
  expect(chats.say(project, { userId: OWNER, text: 'one more' })).toBeUndefined();
  expect(posts()).toEqual([]);
});

describe('a private task and who reads what comes of it (O17)', () => {
  const DM = 'D0GUEST';
  const readAndStart: Script = async ({ call }) => {
    await call('read_task', { task: 'secret' });
    refused = await call('start_task', { title: 'Tell it', context: 'the secret result' });
    return 'ok';
  };
  let refused: { why?: string; ok?: boolean } = {};
  const makePrivate = () => {
    const saved = vault.update(project.id, project.rev, { channelId: CLOSED });
    if (!saved.ok) throw new Error(saved.message);
    project = saved.project;
  };
  beforeEach(() => {
    refused = {};
    put('secret', { channelId: DM, title: 'Secret plan', result: 'the secret result' });
  });

  it('a private channel is not a DM: its members never saw what the DM says', async () => {
    makePrivate();
    script = readAndStart;
    await say('start one from what the DM found');
    expect(refused.why).toContain('비공개 작업');
    expect(arrived).toEqual([]);
    expect(chats.chat(project.id).unsettledOrders()).toEqual([]);
  });

  it('a new task in the very same conversation, or in the DM of someone who sees it all, may know it', async () => {
    placeOf = () => DM;
    script = readAndStart;
    await say('go on in the DM');
    placeOf = () => 'D0OWNER';
    await say('and in mine');
    expect(arrived).toHaveLength(2);
  });

  it('the channel that counts is the one the task is made in, whatever the project’s is', async () => {
    // The project's channel is open, and the person's own tasks go to a private one.
    placeOf = () => CLOSED;
    script = async ({ call }) => {
      await call('start_task', { title: 'Hush', context: '' });
      return 'Started Hush.';
    };
    await say('do it');
    expect(last().about).toEqual(['new2']);
    expect(posts()[0].about).toEqual(['new2']);
  });

  it('one that was to be in a private channel and was not made: only who asked and the owner hear why', async () => {
    placeOf = () => CLOSED;
    onSend = () => ({ state: 'refused', message: '파일을 올리지 못했습니다' });
    const hush: typeof script = async ({ call }) => {
      refused = await call('start_task', { title: 'Hush', context: '' });
      return 'Hush was not made.';
    };
    script = hush;
    await say('hush');
    expect(refused.why).toContain('파일');
    expect(last().about).toHaveLength(1);
    // Its words may be there all the same: of the same message goes on what is for the other one, and no more.
    put('open');
    let whole: { why?: string } = {};
    script = async ({ call }) => {
      await call('start_task', { title: 'Hush too', context: '' });
      onSend = () => undefined;
      const all = { words: 'Hush. Go on with open.', all_of_it: true };
      whole = await call('instruct_task', { task: 'open', context: '', ...all });
      await call('instruct_task', { task: 'open', context: '', words: 'Go on with open.' });
      return 'ok';
    };
    await say('Hush. Go on with open.');
    expect(whole.why).toContain('private task');
    expect(arrived.map(({ order }) => [order.taskId, order.words])).toEqual([['open', 'Go on with open.']]);
    expect(last().about).toEqual([expect.stringMatching(/^o-/)]);
    // The same for one that never arrived, and for a turn that is run again.
    script = hush;
    onSend = () => ({ state: 'unknown' });
    await say('hush again');
    await settle(ORDER_LOST_MS + 2 * LOOK_AGAIN_MS);
    expect(last()).toMatchObject({ text: expect.stringContaining('“Hush”'), about: [expect.stringMatching(/^o-/)] });
  });

  it('a suggestion that follows from a private task brings none of its words to others', async () => {
    placeOf = () => DM;
    script = async ({ call }) => {
      await call('start_task', { title: 'Quiet', context: '' });
      return 'ok';
    };
    await say('the quiet words', { files: [{ name: 'q.png', mimetype: 'image/png', data: Buffer.from('x') }] });
    placeOf = () => OPEN;
    put('open');
    // The report is of another task, and the model names the quiet one.
    script = async ({ call }) => {
      await call('suggest_tasks', { items: [{ title: 'Go on', context: '', after_task: 'new2' }] });
      return 'Shall I?';
    };
    await ended('open');
    await settle(NEWS_QUIET_MS);
    expect(last().suggestions?.[0]).toMatchObject({ words: '' });
    expect(last().suggestions?.[0].files).toBeUndefined();
  });

  it('one that waits in a line is named by its thread: it has another number once it starts', async () => {
    slack.set('line:utq_1', task('line:utq_1', { channelId: CLOSED, sessionKey: undefined, thread: 'k9' }));
    script = async ({ call }) => {
      await call('list_tasks', { private_too: true });
      return 'One waits.';
    };
    await say('what waits?');
    expect(last().about).toContain('k9');
    expect(last().about).not.toContain('line:utq_1');
  });

  it('one that waits in the line has no number yet: its thread names it', async () => {
    placeOf = () => CLOSED;
    onSend = () => ({ state: 'sent', threadKey: 'k7' });
    script = async ({ call }) => {
      await call('start_task', { title: 'Hush', context: '' });
      return 'It waits.';
    };
    await say('do it');
    expect(last().about).toEqual(['k7']);
    // Nobody knows where it is: only its own people see the post.
    onSend = () => ({ state: 'unknown' });
    await say('and this');
    expect(last().about?.[0]).toMatch(/^o-/);
  });

  it('a closed one that cannot be opened does not go on where more people read', async () => {
    put('shut', { channelId: DM, sessionKey: undefined, result: 'the secret result' });
    reopen = async () => ({ ok: false, message: '대화 기록이 없어요' });
    script = async ({ call }) => {
      refused = await call('instruct_task', { task: 'shut', context: '' });
      return 'ok';
    };
    await say('go on');
    expect(refused.why).toContain('비공개 작업');
    expect(arrived).toEqual([]);
  });

  it('a press on a suggestion is asked the same: who reads it, and what the task waits for', async () => {
    put('open');
    script = async ({ call }) => {
      await call('read_task', { task: 'secret' });
      await call('suggest_tasks', {
        items: [
          { title: 'Tell it', context: 'the secret result' },
          { title: 'Tell open', context: 'the secret result', task: 'open' },
          { title: 'Go on', context: '', task: 'secret' },
        ],
      });
      return 'Shall I?';
    };
    await say('what next?');
    const [fresh, open, secret] = last().suggestions ?? [];
    for (const { id } of [fresh, open]) {
      expect(await chats.start(project, id, OWNER)).toMatchObject({ message: expect.stringContaining('비공개 작업') });
    }
    waits.set('secret', { kind: 'permission', id: 'p1', text: 'rm -r build' });
    expect(await chats.start(project, secret.id, OWNER)).toMatchObject({
      message: expect.stringContaining('기다립니다'),
    });
    expect(arrived).toEqual([]);
    // Someone who does not see the post cannot press what is under it.
    vault.allow(project.id, { userId: GUEST, by: OWNER });
    waits.clear();
    expect((await chats.start(project, secret.id, GUEST)).state).toBe('refused');
    expect((await chats.start(project, secret.id, OWNER)).state).toBe('sent');
  });

  it('what was read in someone’s own channel gets into the memory with the owner’s word only', async () => {
    const remember: Script = async ({ call }) => {
      await call('read_task', { task: 'secret' });
      await call('project_memory', { op: 'add', kind: 'fact', title: 'The plan is ready' });
      return 'ok';
    };
    script = remember;
    await say('remember that');
    expect(vault.memory(project.id).view()).toMatchObject({ items: [], proposals: [{}] });
    // The owner's own task in the project's channel saves what it finds by itself, and so may the chat. Not so a guest's.
    makePrivate();
    put('ours', { channelId: CLOSED });
    put('theirs', { channelId: CLOSED, ownerId: GUEST });
    const from =
      (from: string): Script =>
      async ({ call }) => {
        await call('read_task', { task: from });
        await call('project_memory', { op: 'add', kind: 'fact', title: `From ${from}` });
        return 'ok';
      };
    script = from('ours');
    await say('remember this');
    expect(vault.memory(project.id).view()).toMatchObject({ items: [{}], proposals: [{}] });
    script = from('theirs');
    await say('and this');
    expect(vault.memory(project.id).view()).toMatchObject({ items: [{}], proposals: [{}, {}] });
  });

  it('in a project without a channel nothing private is at home, and nothing that is not known any more', async () => {
    const saved = vault.update(project.id, project.rev, { channelId: null });
    if (!saved.ok) throw new Error(saved.message);
    project = saved.project;
    script = async ({ call }) => {
      await call('read_task', { task: 'secret' });
      slack.delete('secret');
      await call('project_memory', { op: 'add', kind: 'fact', title: 'The plan is ready' });
      return 'The secret plan is ready.';
    };
    await say('how is the plan?');
    expect(vault.memory(project.id).view()).toMatchObject({ items: [], proposals: [{}] });
    script = ({ read }) => (read.includes('secret plan is ready') ? 'leaked' : 'clean');
    await say('and the weather?');
    expect(last().text).toBe('clean');
  });

  it('words nobody let in, or that were not answered, are in no other person’s turn', async () => {
    await say('the held words', { userId: GUEST, held: true });
    let found: any;
    script = async ({ call }) => {
      found = [await call('find_posts', { words: 'held words' }), await call('read_post', { post: posts()[0].id })];
      return 'ok';
    };
    await say('did anyone write?');
    expect(found[0].posts).toEqual([]);
    expect(found[1].ok).toBe(false);
  });
});

describe('an order goes where it was meant to (O13)', () => {
  it('an answer is for the question it was given for, and work is not an answer', async () => {
    put('a');
    waits.set('a', { kind: 'question', id: 'q1', text: 'Red or blue?' });
    onSend = () => ({ state: 'unknown' });
    script = async ({ call }) => {
      await call('pass_answer', { task: 'a' });
      return 'Passed on.';
    };
    await say('blue');
    onSend = () => undefined;
    // The bot was gone, and the task asks something else by now.
    waits.set('a', { kind: 'question', id: 'q2', text: 'Which size?' });
    script = () => 'ok';
    await killAndRestart();
    expect(arrived).toEqual([]);
    expect(last()).toMatchObject({ text: expect.stringContaining('“Task a”'), tasks: [{ taskId: 'a', how: 'again' }] });
    expect(chats.chat(project.id).unsettledOrders()).toEqual([]);
  });

  it('words answer only what was asked before they were written', async () => {
    put('a');
    let refused: { why?: string } = {};
    script = async ({ call }) => {
      refused = await call('pass_answer', { task: 'a' });
      return 'ok';
    };
    waits.set('a', { kind: 'question', id: 'q2', text: 'Which size?', at: Date.now() + 1 });
    await say('blue');
    expect(refused.why).toContain('after the person wrote');
    expect(arrived).toEqual([]);
  });

  it('what follows from a task follows from the work it was given, not from whoever answered its question', async () => {
    vault.allow(project.id, { userId: GUEST, by: OWNER });
    script = async ({ call }) => {
      await call('start_task', { title: 'Paint', context: '' });
      return 'ok';
    };
    await say('paint it, then wash it');
    waits.set('new1', { kind: 'question', id: 'q1', text: 'Red or blue?' });
    script = async ({ call }) => {
      await call('pass_answer', { task: 'new1' });
      return 'ok';
    };
    await say('blue', { userId: GUEST });
    waits.clear();
    script = async ({ call }) => {
      await call('start_task', { title: 'Wash', context: '', after_task: 'new1' });
      return 'ok';
    };
    await ended('new1');
    await settle(NEWS_QUIET_MS);
    expect(arrived[2].order).toMatchObject({ title: 'Wash', userId: OWNER, words: 'paint it, then wash it' });
  });

  it('a new task for a closed one counts among the new ones of the turn', async () => {
    reopen = async () => ({ ok: false, message: '대화 기록이 없어요' });
    for (let n = 0; n < NEW_TASKS_PER_TURN + 1; n += 1) put(`shut${n}`, { sessionKey: undefined });
    script = async ({ call }) => {
      for (let n = 0; n < NEW_TASKS_PER_TURN + 1; n += 1)
        await call('instruct_task', { task: `shut${n}`, context: '' });
      return 'ok';
    };
    await say('all of them again');
    expect(arrived).toHaveLength(NEW_TASKS_PER_TURN);
    expect(last().cut).toBe('limit');
  });

  it('one that never arrived is said, once, also when it had no task yet', async () => {
    onSend = () => ({ state: 'unknown' });
    script = async ({ call }) => {
      await call('start_task', { title: 'Paint', context: '' });
      return 'Started.';
    };
    await say('paint');
    await settle(ORDER_LOST_MS + 2 * LOOK_AGAIN_MS);
    await settle(LOOK_AGAIN_MS * 3);
    expect(written().map((post) => post.text)).toEqual([
      'Started.',
      expect.stringContaining('“Paint” 작업을 시작하지'),
    ]);
    // The same at a start: the channel is gone by then.
    await say('paint again');
    onSend = () => ({ state: 'refused', message: '채널이 없습니다' });
    script = () => 'ok';
    await killAndRestart();
    expect(last().text).toContain('채널이 없습니다');
    expect(chats.chat(project.id).unsettledOrders()).toEqual([]);
  });

  it('a task named by an earlier number is read under the one it has', async () => {
    put('a2', { earlier: ['a'] });
    answers.set('a2', 'It is blue.');
    let read: { lastAnswer?: string } = {};
    script = async ({ call }) => {
      read = await call('read_task', { task: 'a' });
      return 'ok';
    };
    await say('how is a?');
    expect(read.lastAnswer).toBe('It is blue.');
  });
});

describe('a start of the bot (O9)', () => {
  it('nothing starts in a chat until it is known what became of its orders', async () => {
    onSend = () => ({ state: 'unknown' });
    script = async ({ call }) => {
      await call('start_task', { title: 'Paint', context: '' });
      await call('suggest_tasks', { items: [{ title: 'Wash', context: '' }] });
      return 'ok';
    };
    await say('paint');
    const [idea] = last().suggestions ?? [];
    chats.forget(project.id);
    chats.shutdown();
    chats = bot();
    let go = () => {};
    onSend = () => undefined;
    const before = turns.length;
    // The page is up before the chats are: someone writes, looks and presses.
    chats.open(project.id);
    await say('and now?');
    chats.look();
    expect(await chats.start(project, idea.id, OWNER)).toMatchObject({ state: 'refused' });
    await settle(LOOK_AGAIN_MS * 2);
    expect([turns.length, arrived.length]).toEqual([before, 0]);
    script = () => new Promise((resolve) => (go = () => resolve('ok')));
    await chats.boot();
    await settle();
    expect(arrived).toHaveLength(1);
    expect(turns).toHaveLength(before + 1);
    go();
  });

  it('a press it died in: started when its order arrived, and to be pressed again when there was none', async () => {
    script = async ({ call }) => {
      await call('suggest_tasks', {
        items: [
          { title: 'Paint', context: '' },
          { title: 'Wash', context: '' },
        ],
      });
      return 'Shall I?';
    };
    await say('the rocket');
    const [paint, wash] = last().suggestions ?? [];
    const store = chats.chat(project.id);
    store.moveSuggestion(wash.id, 'open', 'starting', { startedBy: OWNER });
    // It arrives, and nothing of that is written down any more.
    onSend = (order) => {
      arrived.push({ order, files: [] });
      store.retire();
      return { state: 'sent' };
    };
    await chats.start(project, paint.id, OWNER).catch(() => {});
    onSend = () => undefined;
    await killAndRestart();
    expect(last().suggestions?.map(({ state }) => state)).toEqual(['started', 'open']);
    expect(arrived).toHaveLength(1);
    expect((await chats.start(project, wash.id, OWNER)).state).toBe('sent');
  });

  it('what was on its way to a private channel is not sent to another one after a restart', async () => {
    await say('hello');
    const store = chats.chat(project.id);
    const words = { title: 'Hush', words: 'It costs five.', text: 'It costs five.', userId: OWNER };
    const { order } = store.beginOrder({ ...words, key: 'k', runId: 't-9#1', rootPostId: posts()[0].id, how: 'new' });
    store.settleOrder(order.id, 'begun', { hidden: true, channelId: CLOSED });
    placeOf = () => OPEN;
    await killAndRestart();
    expect(arrived).toEqual([]);
    expect(chats.chat(project.id).read().orders[0].state).toBe('refused');
  });

  it('the post of a turn that is run again names what the first run gave', async () => {
    placeOf = () => CLOSED;
    script = async ({ call }) => {
      await call('start_task', { title: 'Hush', context: '' });
      return new Promise(() => {});
    };
    await say('do it quietly');
    script = () => 'It is on its way.';
    await killAndRestart();
    expect(last()).toMatchObject({ tasks: [{ how: 'new', taskId: 'new1' }], about: ['new1'] });
  });

  it('a press takes the files of the words along', async () => {
    script = async ({ call }) => {
      await call('suggest_tasks', { items: [{ title: 'Fix the picture', context: '' }] });
      return 'Shall I?';
    };
    await say('look at this', { files: [{ name: 'shot.png', mimetype: 'image/png', data: Buffer.from('png') }] });
    await chats.start(project, last().suggestions?.[0].id ?? '', OWNER);
    expect(arrived[0].files).toEqual(['shot.png']);
  });
});

describe('two who say how an order ended (O9)', () => {
  const instruct =
    (title = 'Paint'): Script =>
    async ({ call }) => {
      await call('start_task', { title, context: '' });
      return 'ok';
    };
  /** The order is on its way until `land` is called. */
  let land: (sent: OrderSent) => void;
  const slowly = () => {
    startTask = () => new Promise((resolve) => (land = resolve));
  };
  const orders = () => chats.chat(project.id).read().orders;

  it('one that is on its way is not given up, however long it takes', async () => {
    slowly();
    script = instruct();
    await say('paint');
    await settle(ORDER_LOST_MS + 3 * LOOK_AGAIN_MS);
    expect(orders()[0].state).toBe('begun');
    land({ state: 'sent', taskId: 'new1' });
    await settle();
    expect(orders()[0]).toMatchObject({ state: 'sent', taskId: 'new1' });
    expect(written().map((post) => post.text)).toEqual(['ok']);
  });

  it('what was archived does not come back with a late answer, nor does an order made after a long wait', async () => {
    slowly();
    script = instruct();
    await say('paint');
    put('shut', { sessionKey: undefined });
    let opened = () => {};
    vault.setArchived(project.id, true);
    chats.close(project.id);
    vault.setArchived(project.id, false);
    land({ state: 'unknown' });
    await settle();
    expect(orders()[0].state).toBe('refused');
    reopen = () => new Promise((resolve) => (opened = () => resolve({ ok: true, taskId: 'shut' })));
    script = async ({ call }) => {
      await call('instruct_task', { task: 'shut', context: '' });
      return 'ok';
    };
    await say('go on');
    vault.setArchived(project.id, true);
    chats.close(project.id);
    vault.setArchived(project.id, false);
    opened();
    await settle();
    expect(orders()).toHaveLength(1);
    expect(arrived).toEqual([]);
  });

  it('one that cannot be looked for is said to be unsure after a while, and not sent again', async () => {
    onSend = () => ({ state: 'unknown' });
    script = instruct();
    await say('paint');
    findOrder = async () => {
      throw new Error('no log');
    };
    await killAndRestart();
    expect(orders()[0].state).toBe('begun');
    await settle(ORDER_LOST_MS + 2 * LOOK_AGAIN_MS);
    expect(last().text).toContain('확인하지 못했습니다');
    expect(arrived).toEqual([]);
  });

  it('a press whose order was lost can be made again', async () => {
    script = async ({ call }) => {
      await call('suggest_tasks', { items: [{ title: 'Paint', context: '' }] });
      return 'Shall I?';
    };
    await say('the rocket');
    const [idea] = last().suggestions ?? [];
    onSend = () => ({ state: 'unknown' });
    expect((await chats.start(project, idea.id, OWNER)).state).toBe('unknown');
    await settle(ORDER_LOST_MS + 2 * LOOK_AGAIN_MS);
    onSend = () => undefined;
    expect((await chats.start(project, idea.id, OWNER)).state).toBe('sent');
  });

  it('work that may have arrived is nobody’s to go on from: neither the last one’s nor the one’s before', async () => {
    vault.allow(project.id, { userId: GUEST, by: OWNER });
    put('a');
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: '' });
      return 'ok';
    };
    await say('paint it');
    onSend = () => ({ state: 'unknown' });
    await say('wash it', { userId: GUEST });
    let refused: { why?: string } = {};
    script = async ({ call }) => {
      refused = await call('start_task', { title: 'Next', context: '', after_task: 'a' });
      return 'ok';
    };
    await ended('a');
    await settle(NEWS_QUIET_MS);
    expect(refused.why).toContain('not known yet');
  });

  it('a report that is run again names the next step the first run gave, and gives no other', async () => {
    script = instruct('Plan');
    await say('plan, then build');
    let runs = 0;
    script = async ({ call, read }) => {
      runs += 1;
      if (runs === 1) await call('start_task', { title: 'Build', context: '', after_task: 'new1' });
      if (runs === 1) return new Promise(() => {});
      expect(read).toContain('started “Build”');
      return FAILS;
    };
    await ended('new1');
    await settle(NEWS_QUIET_MS);
    await killAndRestart();
    await settle(3_600_000);
    expect(runs).toBe(2);
    expect(last()).toMatchObject({ cut: 'failed', tasks: [{ taskId: 'new2', how: 'new' }, { taskId: 'new1' }] });
  });
});

describe('when something does not work', () => {
  const failing = () => turns.filter((turn) => JSON.stringify(turn.content).includes('<task-news>')).length;

  it('a report that failed after it gave the next step is told, and gives it no second time', async () => {
    script = async ({ call }) => {
      await call('start_task', { title: 'Plan', context: '' });
      return 'Planning.';
    };
    await say('plan it, then build it');
    script = async ({ call }) => {
      await call('start_task', { title: 'Build', context: '', after_task: 'new1' });
      return FAILS;
    };
    await ended('new1');
    await settle(NEWS_QUIET_MS);
    await settle(3_600_000);
    expect(arrived.map(({ order }) => order.title)).toEqual(['Plan', 'Build']);
    expect(last()).toMatchObject({ cut: 'failed', tasks: [{ taskId: 'new2' }, { taskId: 'new1', how: 'report' }] });
  });

  it('a report that never works names its tasks and ends; the next news is told as ever', async () => {
    put('a');
    // What someone asks in between does not begin the count again.
    script = ({ read }) => (read.includes('<task-news>') ? FAILS : 'Hello.');
    await ended('a');
    await settle(NEWS_QUIET_MS);
    await say('hello');
    await settle(3_600_000);
    expect(failing()).toBe(3);
    expect(written()).toMatchObject([{ text: 'Hello.' }, { cut: 'failed', tasks: [{ taskId: 'a', how: 'report' }] }]);
    expect(last().about).toBeUndefined();
    script = () => 'A is done.';
    await ended('a');
    await settle(NEWS_QUIET_MS);
    expect(last().text).toBe('A is done.');
  });

  it('a chat that cannot be written does not end the bot, and goes on when it can be', async () => {
    const lost: unknown[] = [];
    const heard = (error: unknown) => lost.push(error);
    process.on('unhandledRejection', heard);
    const folder = path.join(dataDir, 'project-vault', project.id);
    try {
      let go = (_text: string) => {};
      script = () => new Promise<string>((resolve) => (go = resolve));
      await say('hello');
      fs.renameSync(folder, `${folder}-gone`);
      changed = () => {
        throw new Error('a page');
      };
      go('Hello.');
      await settle(LOOK_AGAIN_MS);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      vi.useFakeTimers({ now: 5_000_000 });
      expect(lost).toEqual([]);
    } finally {
      process.off('unhandledRejection', heard);
      if (fs.existsSync(`${folder}-gone`)) fs.renameSync(`${folder}-gone`, folder);
    }
    changed = () => {};
    script = () => 'Hello again.';
    chats.look();
    await settle();
    expect(last().text).toBe('Hello again.');
  });

  it('a chat whose project was deleted is written back by nothing that is still on its way', async () => {
    let go = () => {};
    const store = chats.chat(project.id);
    put('a', { sessionKey: undefined });
    reopen = () => new Promise((resolve) => (go = () => resolve({ ok: true, taskId: 'a' })));
    script = async ({ call }) => {
      await call('instruct_task', { task: 'a', context: '' });
      return 'ok';
    };
    await say('go on with a');
    chats.forget(project.id);
    vault.delete(project.id);
    go();
    await settle();
    expect(fs.existsSync(path.join(dataDir, 'project-vault', project.id, 'chat.json'))).toBe(false);
    expect(() => store.say({ userId: OWNER, text: 'late' })).toThrow('gone');
  });
});

describe('an archived project that is brought back (O18)', () => {
  it('a turn from before is no news when it ends late, and a post that failed is not asked again meanwhile', async () => {
    put('a');
    script = () => FAILS;
    const post = await say('hello');
    const before = Date.now();
    await settle(1_000);
    vault.setArchived(project.id, true);
    chats.close(project.id);
    expect(chats.sayAgain(project.id, post.id)).toBe(false);
    vault.setArchived(project.id, false);
    chats.taskNews(project.id, { id: `a:${before}`, taskId: 'a', kind: 'stopped', at: Date.now() }, before);
    await settle(LOOK_AGAIN_MS * 3);
    expect(turns).toHaveLength(1);
    script = () => 'A is done.';
    await ended('a');
    await settle(NEWS_QUIET_MS);
    expect(last().text).toBe('A is done.');
  });

  it('does not tell what its tasks did when they were stopped, or what the bot died in before', async () => {
    put('a');
    vault.openTurn('a', { at: 5, request: 'count' });
    chats.shutdown();
    vault = new ProjectVault(dataDir);
    vault.settleOpenTurns();
    setProjectVault(vault);
    script = () => 'ok';
    vault.setArchived(project.id, true);
    chats.close(project.id);
    chats.taskNews(project.id, { id: 'a:9', taskId: 'a', kind: 'stopped', at: Date.now() });
    vault.setArchived(project.id, false);
    await killAndRestart();
    await settle(LOOK_AGAIN_MS * 3);
    expect(turns).toEqual([]);
    expect(written()).toEqual([]);
  });

  it('does not send what was on its way, or go on with the reply the bot died in', async () => {
    onSend = () => ({ state: 'unknown' });
    script = async ({ call }) => {
      await call('start_task', { title: 'Paint', context: '' });
      return new Promise(() => {});
    };
    await say('paint');
    // Archived while the bot was down: the next start finds it so.
    chats.shutdown();
    vault.setArchived(project.id, true);
    onSend = () => undefined;
    await killAndRestart();
    vault.setArchived(project.id, false);
    const before = turns.length;
    await killAndRestart();
    await settle(LOOK_AGAIN_MS * 3);
    expect([turns.length, arrived.length]).toEqual([before, 0]);
    expect(posts()).toMatchObject([{ state: 'dropped' }]);
  });
});

it('a correction and a new piece of work in one message go to two places at once (S5)', async () => {
  put('a', { group: 'running' });
  goingOn.add('a');
  script = async ({ call }) => {
    await Promise.all([
      call('instruct_task', { task: 'a', context: 'Only the colour is yours.' }),
      call('start_task', { title: 'Wash it', context: 'Only the washing is yours.' }),
    ]);
    return 'Both.';
  };
  await say('make it blue instead, and wash it too');
  expect(arrived.map(({ order }) => [order.how, order.taskId])).toEqual([
    ['again', 'a'],
    ['new', undefined],
  ]);
  for (const { order } of arrived) expect(order.text).toContain('make it blue instead, and wash it too');
});

it('what someone told a task directly, and what came of it, is there for the chat to read (S14)', async () => {
  put('a');
  answers.set('a', 'The door is green now.');
  said.set('a', [{ at: 5, by: 'Owner', text: 'paint the door green' }]);
  let read: any;
  script = async ({ call }) => {
    read = await call('read_task', { task: 'a' });
    return 'It is green.';
  };
  await say('what about the door?');
  expect(read).toMatchObject({
    lastAnswer: 'The door is green now.',
    lastSaidToIt: [{ by: 'Owner', text: 'paint the door green' }],
  });
});
