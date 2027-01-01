/**
 * S9 of .prd/50 with a real kill: a process with the bot's own project chat (its vault, service, orders, host and the
 * records of open turns) is killed with SIGKILL at random moments, over and over, on one data folder. In the end every
 * message has started one task, and the end of every task is in one post of the chat, none in two and none missing. A
 * turn that was killed three times says so and ends; then 다시 묻기 is pressed, as a person would.
 *
 *   SOMA_CONFIG_DIR=$(mktemp -d) npx tsx scripts/verification/probe-project-chat-kill.ts [kills=60] [messages=30]
 *
 * The model is a script and Slack is a file for each task's conversation; nothing leaves the machine. Time runs 20 times
 * as fast in the killed process, so that the chat's pauses (8 s of quiet before a report) are short. A task whose turn
 * was cut is taken up again by the next process every other time, as a restart does, and otherwise stays cut.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteJson } from '@soma/common/atomic-json';
import { projectBoard } from '../../src/projects/board';
import { setProjectChats } from '../../src/projects/chat/active';
import { createChatHost } from '../../src/projects/chat/host';
import { ProjectChats } from '../../src/projects/chat/service';
import { ChatStore } from '../../src/projects/chat/store';
import { tellProjectChat } from '../../src/projects/chat/wire';
import * as cutTurns from '../../src/projects/cut-turns';
import { ProjectVault, setProjectVault } from '../../src/projects/vault';

const SPEED = 20;
const OWNER = 'U0EXAMPLE';

async function child(dir: string, epoch: number, messages: number): Promise<void> {
  const realNow = Date.now.bind(Date);
  const realTimeout = globalThis.setTimeout;
  const realInterval = globalThis.setInterval;
  Date.now = () => Math.floor(epoch + (realNow() - epoch) * SPEED);
  globalThis.setTimeout = ((fn: () => void, ms = 0) => realTimeout(fn, ms / SPEED)) as typeof setTimeout;
  globalThis.setInterval = ((fn: () => void, ms = 0) => realInterval(fn, ms / SPEED)) as typeof setInterval;
  const pause = (most: number) => new Promise<void>((resolve) => realTimeout(resolve, Math.random() * most));

  const vault = new ProjectVault(dir);
  setProjectVault(vault);
  const saidFile = (taskId: string) => path.join(dir, `said-${taskId}.json`);
  const working = new Map<string, string>();

  /** The task works for a moment; its end is on record first, and the chat hears of it a moment later. */
  const work = async (taskId: string, turn: ReturnType<typeof cutTurns.startedTurn>) => {
    await pause(60);
    // Killed in the middle of it: the next process finds this file or the one before, never half of one.
    atomicWriteJson(saidFile(taskId), [{ clientRef: turn.ref }]);
    await pause(200);
    cutTurns.closeRecordedTurn(turn);
    await pause(20);
    working.delete(taskId);
    tellProjectChat({ taskId }, { outcome: 'completed' });
  };

  const host = createChatHost({
    board: (project) => projectBoard(project, () => undefined),
    live: (taskId) => {
      const key = working.get(taskId);
      return key ? ({ key, session: { taskId }, card: {} } as never) : undefined;
    },
    goesOn: () => true,
    taskAt: (sessionKey) => [...working].find(([, key]) => key === sessionKey)?.[0],
    readWorkLog: async () => ({ entries: [], hasMore: false }),
    readTurns: async (taskId) =>
      fs.existsSync(saidFile(taskId)) ? JSON.parse(fs.readFileSync(saidFile(taskId), 'utf8')) : [],
    newTasks: {
      context: async () =>
        ({
          models: [{ nickname: 'm', model: 'm', label: 'M', battery: null }],
          defaultModel: 'm',
          efforts: ['high'],
          defaultEffort: 'high',
          channels: [],
          defaultChannelId: 'C0EXAMPLE',
          autogoalDefault: false,
        }) as never,
      start: async (_userId, submission) => {
        await pause(10);
        const project = vault.all()[0];
        const taskId = `t${vault.tasks(project.id).length + 1}`;
        const sessionKey = `C0EXAMPLE-${taskId}`;
        const ref = submission.projectOrder?.id;
        const turn = cutTurns.startedTurn({ user: OWNER, text: submission.prompt, dashboardClientRef: ref });
        const joined = vault.join(project.id, {
          taskId,
          sessionKey,
          channelId: 'C0EXAMPLE',
          conversationId: taskId,
          title: submission.projectOrder?.title ?? '',
          request: turn.request ?? '',
          result: '',
          lastActivityAt: Date.now(),
          costUsd: 0,
          links: [],
          turn,
        });
        if (!joined.ok) throw new Error(joined.message);
        working.set(taskId, sessionKey);
        void work(taskId, turn);
        await pause(10);
        return { channel: 'C0EXAMPLE', threadTs: taskId, sessionKey, status: 'running' };
      },
    },
    launched: () => {},
    send: async () => {},
    queuedSend: () => false,
    callOf: async () => undefined,
    answerCall: async () => ({ ok: false, message: 'no' }),
    sentFrom: () => [],
    request: async () => ({ status: 404, body: {} }),
    outside: async () => [],
    takeIn: async () => ({ ok: false, message: 'no' }),
    takeOut: () => ({ ok: false, message: 'no' }),
    recallSend: () => false,
    pullState: () => undefined,
    prompt: async () => null,
    press: { allow: async () => 'no', goOn: async () => 'no', startPlan: async () => 'no' },
    reopen: async () => ({ ok: false, message: 'not here' }),
    leaveFor: () => undefined,
    nameOf: () => 'Kim',
    langOf: () => 'ko',
    account: async () => ({ env: {} }),
    modelOf: () => ({ model: 'm' }),
    think: async ({ content, tools }) => {
      const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
      await pause(30);
      // Several messages may have come together; what was given before the kill is named, and is not to be given again.
      const given = text.split('must not give again:')[1] ?? '';
      const jobs = [...text.matchAll(/<message[^>]*>\n(job \d+)\n/g)].map(([, job]) => job);
      for (const job of jobs.filter((each) => !given.includes(`“${each}”`))) {
        const answer = await tools
          .find(({ name }) => name === 'start_task')
          ?.run({ title: job, context: '', other_work: true });
        if (answer?.isError) throw new Error(`${job}: ${answer.text}`);
        await pause(10);
      }
      await pause(30);
      return { end: 'done', text: jobs.length ? `Started ${jobs.join(', ')}.` : 'Told.' };
    },
    heard: () => {},
    reads: () => true,
    hears: () => false,
    tell: async () => {},
    pageOf: () => undefined,
  });

  const cuts = cutTurns.settleCutTurns();
  const chats = new ProjectChats(host, dir);
  setProjectChats(chats);
  const project = vault.all()[0];
  for (const taskId of cuts.keys()) {
    if (Math.random() < 0.5) continue;
    // Taken up again by the restart: a turn of the host's own.
    const turn = cutTurns.startedTurn({ user: OWNER, synthetic: true });
    working.set(taskId, `C0EXAMPLE-${taskId}`);
    cutTurns.openRecordedTurn(taskId, turn);
    cutTurns.forgetCut(taskId);
    void work(taskId, turn);
  }
  chats.open(project.id);
  process.stdout.write('BOOT\n');
  await chats.boot();
  process.stdout.write('READY\n');
  const store = chats.chat(project.id);
  const askAgain = () => {
    for (const post of store.read().posts.filter(({ state }) => state === 'failed')) {
      if (chats.sayAgain(project.id, post.id)) fs.appendFileSync(path.join(dir, 'asked-again'), '.');
    }
  };
  askAgain();
  const before = [...store.older(), ...store.read().posts];
  for (let n = 1; n <= messages; n += 1) {
    if (before.some((post) => post.requestId === `request-${n}`)) continue;
    await pause(150);
    // One turn takes what waits, and starts eight tasks at most.
    while (store.read().posts.filter((post) => post.state === 'queued').length > 3) await pause(50);
    chats.say(project, { userId: OWNER, text: `job ${n}`, requestId: `request-${n}` });
  }
  // Until nothing is open any more: then the parent, which did not kill it, reads the folder.
  for (;;) {
    await pause(200);
    askAgain();
    const { turn, posts } = store.read();
    const busy = turn || working.size || store.pending().length || posts.some((p) => p.state === 'queued');
    if (!busy && !store.unsettledOrders().length) process.exit(0);
  }
}

/** Longer than any process of it takes, on a busy machine too: one that hangs is a failure and not a wait. */
const HANGS_MS = 10 * 60_000;

/**
 * One process on the folder. `killAfter`: SIGKILL so long after it is up, or after it began to take up what the last one
 * left (`BOOT`); none: it ends by itself.
 */
const live = (args: string[], killAfter?: number, from: 'BOOT' | 'READY' = 'READY') =>
  new Promise<{ code: number | null; signal: string | null; errors: string }>((resolve, reject) => {
    const env = {
      PATH: process.env.PATH,
      TMPDIR: os.tmpdir(),
      HOME: args[1],
      SOMA_CONFIG_DIR: args[1],
      DATA_DIR: args[1],
    } as NodeJS.ProcessEnv;
    const bot = spawn(process.execPath, [...process.execArgv, __filename, ...args], { env });
    let errors = '';
    bot.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    bot.stdout.on('data', (chunk) => {
      if (killAfter !== undefined && String(chunk).includes(from)) setTimeout(() => bot.kill('SIGKILL'), killAfter);
    });
    const hangs = setTimeout(() => {
      bot.kill('SIGKILL');
      reject(new Error(`a process did not come to its end in ${HANGS_MS / 60_000} minutes: ${errors.slice(-2000)}`));
    }, HANGS_MS);
    bot.on('exit', (code, signal) => {
      clearTimeout(hangs);
      resolve({ code, signal, errors });
    });
  });

async function parent(kills: number, messages: number): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-kill-'));
  const made = new ProjectVault(dir).create(OWNER, { name: 'Example' });
  if (!made.ok) throw new Error(made.message);
  const args = ['child', dir, String(Date.now()), String(messages)];
  let killed = 0;
  for (let n = 0; n < kills; n += 1) {
    // Every third in the first moments of its start, when it finishes the orders the last one died over.
    const { code, signal, errors } = await (n % 3 === 2
      ? live(args, Math.random() * 30, 'BOOT')
      : live(args, Math.random() * 900));
    if (signal === 'SIGKILL') killed += 1;
    else if (code !== 0) throw new Error(`the process fell by itself: ${errors.slice(-2000)}`);
  }
  // One that came to its end before its time to be killed shows nothing.
  if (killed < kills / 2) throw new Error(`only ${killed} of ${kills} were killed: give it more messages`);
  const { code, errors } = await live(args);
  if (code !== 0) throw new Error(`the last process fell: ${errors.slice(-2000)}`);
  if (process.env.SHOW) console.log(errors.slice(-6000));

  const vault = new ProjectVault(dir);
  const chat = new ChatStore(dir, made.project.id);
  const posts = [...chat.older(), ...chat.read().posts];
  const tasks = vault.tasks(made.project.id);
  const jobs = new Map<string, number>();
  for (const { title } of tasks) jobs.set(title, (jobs.get(title) ?? 0) + 1);
  const told = new Map<string, number>();
  for (const post of posts) {
    for (const { how, taskId } of post.tasks ?? []) {
      if (how === 'report' && taskId) told.set(taskId, (told.get(taskId) ?? 0) + 1);
    }
  }
  const { events } = chat.read();
  const cut = events.filter(({ kind }) => kind === 'interrupted').length;
  const again = fs.existsSync(path.join(dir, 'asked-again')) ? fs.statSync(path.join(dir, 'asked-again')).size : 0;
  console.log(
    `killed ${killed} times, ${messages} messages (${again} asked again), ${tasks.length} tasks, ${events.length} ends (${cut} cut)`,
  );
  const wrong = [
    ...(tasks.length === messages ? [] : [`${tasks.length} tasks for ${messages} messages`]),
    ...[...Array(messages)]
      .map((_, n) => `job ${n + 1}`)
      .filter((job) => jobs.get(job) !== 1)
      .map((job) => {
        const post = posts.find(({ text }) => text === job);
        return `${job}: ${jobs.get(job) ?? 0} tasks, its post ${post?.state ?? 'is not there'} ${post?.error ?? ''}`;
      }),
    ...tasks
      .filter(({ taskId }) => told.get(taskId) !== 1)
      .map(
        ({ taskId }) =>
          `${taskId}: told ${told.get(taskId) ?? 0} times ${JSON.stringify(events.filter((event) => event.taskId === taskId))}`,
      ),
  ];
  console.log(wrong.length ? `WRONG\n${wrong.join('\n')}` : 'every message one task, every task told once');
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(wrong.length ? 1 : 0);
}

const [first, ...rest] = process.argv.slice(2);
if (first === 'child') void child(rest[0], Number(rest[1]), Number(rest[2]));
else void parent(Number(first ?? 60), Number(rest[0] ?? 30));
