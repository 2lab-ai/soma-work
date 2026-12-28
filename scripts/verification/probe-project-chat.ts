/**
 * What a real model does as a project's chat: S1–S6 of .prd/50, one after the other in one conversation, as the bot runs
 * them (its service, its tools, its prompt, the Agent SDK). The tasks are stand-ins: a list of threads whose answers are
 * written here. All of it is example data.
 *
 *   SOMA_CONFIG_DIR=$(mktemp -d) ANTHROPIC_API_KEY=local npx tsx scripts/verification/probe-project-chat.ts [model] [runs]
 *
 * It needs an llmux that answers at ANTHROPIC_BASE_URL. Prints each turn, and at the end which checks held; the exit
 * code is 1 when one did not.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runHostToolTurn } from '../../src/agent-runtime/host-tool-turn';
import { calculateTokenCost } from '../../src/metrics/model-registry';
import type { ProjectTaskView } from '../../src/projects/board';
import type { ChatHost } from '../../src/projects/chat/port';
import { ProjectChats } from '../../src/projects/chat/service';
import type { ChatOrder, ChatPost } from '../../src/projects/chat/store';
import { type Project, ProjectVault, setProjectVault } from '../../src/projects/vault';

const [model = 'claude-opus-5-6', runs = '1'] = process.argv.slice(2);
const OWNER = 'U0EXAMPLE';
const results: { run: number; check: string; held: boolean; saw: string }[] = [];

interface World {
  tasks: Map<string, ProjectTaskView>;
  answers: Map<string, string>;
  orders: ChatOrder[];
  running: Set<string>;
}

async function oneRun(run: number): Promise<void> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-chat-'));
  const vault = new ProjectVault(dataDir);
  setProjectVault(vault);
  const made = vault.create(OWNER, {
    name: 'Example shop',
    goal: 'Keep the two services of the example shop healthy.',
    instructions: 'Repositories: example/orders (API) and example/web (site).',
  });
  if (!made.ok) throw new Error(made.message);
  const project: Project = made.project;
  const world: World = { tasks: new Map(), answers: new Map(), orders: [], running: new Set() };
  const calls: string[] = [];

  const host: ChatHost = {
    board: () => ({ tasks: [...world.tasks.values()], counts: {} as never, costUsd: 0, usage: {} as never }),
    goesOn: (taskId) => world.running.has(taskId),
    waitsFor: () => undefined,
    lastAnswer: async (taskId) => {
      const text = world.answers.get(taskId);
      return text === undefined ? undefined : { text, clipped: false };
    },
    lastSaid: async (taskId) =>
      world.orders
        .filter((order) => order.taskId === taskId)
        .map((order) => ({ at: order.at, by: 'the project’s chat', text: order.text })),
    linkOf: (_project, taskId) => `/dashboard/projects/${project.id}#task=${taskId}`,
    startTask: async (_project, order) => {
      const taskId = `t${world.tasks.size + 1}`;
      const now = Date.now();
      world.tasks.set(taskId, {
        taskId,
        title: order.title,
        request: order.words.split('\n')[0],
        result: '',
        links: [],
        costUsd: 0,
        joinedAt: now,
        lastActivityAt: now,
        group: 'running',
        channelId: '',
        ownerId: order.userId,
        sessionKey: `work:C0EXAMPLE:${taskId}`,
      });
      world.running.add(taskId);
      world.orders.push({ ...order, taskId });
      return { state: 'sent', taskId };
    },
    sendToTask: async (_project, order) => {
      world.orders.push(order);
      const task = world.tasks.get(order.taskId ?? '');
      if (task) world.tasks.set(task.taskId, { ...task, group: 'running', lastActivityAt: Date.now() });
      if (task) world.running.add(task.taskId);
      return { state: 'sent', taskId: order.taskId };
    },
    findOrder: async () => undefined,
    reopen: async (_project, taskId) => ({ ok: true, taskId }),
    leaveFor: () => undefined,
    startsPrivate: () => false,
    nameOf: () => 'Kim',
    account: async () => ({
      model,
      env: {
        PATH: process.env.PATH,
        HOME: dataDir,
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      },
    }),
    think: async (input) => {
      const started = Date.now();
      let first = 0;
      const result = await runHostToolTurn({
        ...input,
        cwd: dataDir,
        prices: { calculateTokenCost },
        onText: (text) => {
          first ||= Date.now() - started;
          input.onText?.(text);
        },
        tools: input.tools.map((tool) => ({
          ...tool,
          run: async (args) => {
            const answer = await tool.run(args);
            calls.push(tool.name);
            console.log(
              `    · ${tool.name} ${JSON.stringify(args)}${answer.isError ? `  → refused: ${answer.text}` : ''}`,
            );
            return answer;
          },
        })),
      });
      const { usage } = result;
      console.log(
        `    (${result.end}, first words after ${first} ms, ${Date.now() - started} ms, in ${usage?.inputTokens} + cache ${usage?.cacheReadInputTokens} read / ${usage?.cacheCreationInputTokens} written, out ${usage?.outputTokens}, $${(usage?.totalCostUsd ?? 0).toFixed(4)})`,
      );
      if (result.error) console.log(`    error: ${result.error}`);
      return result;
    },
    changed: () => {},
    growing: () => {},
  };
  const chats = new ProjectChats(host, dataDir);
  const store = chats.chat(project.id);
  chats.open(project.id);

  const rest = async () => {
    do await new Promise((resolve) => setTimeout(resolve, 200));
    while (store.read().turn || store.read().posts.some((post) => post.state === 'queued'));
  };
  const written = () => store.read().posts.filter((post) => post.by === 'project');
  const step = async (text: string) => {
    const orders = world.orders.length;
    calls.length = 0;
    console.log(`\n  Kim: ${text}`);
    chats.say(project, { userId: OWNER, text });
    await rest();
    const post = written()[written().length - 1] as ChatPost;
    console.log(`  project: ${post?.text}`);
    return { post, orders: world.orders.slice(orders), calls: [...calls] };
  };
  const end = async (answers: Record<string, string>) => {
    const orders = world.orders.length;
    const before = written().length;
    for (const [taskId, answer] of Object.entries(answers)) {
      const task = world.tasks.get(taskId) as ProjectTaskView;
      world.answers.set(taskId, answer);
      world.tasks.set(taskId, { ...task, group: 'resting', result: answer.split('\n')[0], lastActivityAt: Date.now() });
      world.running.delete(taskId);
      chats.taskNews(project.id, { id: `${taskId}:${Date.now()}`, taskId, kind: 'done', at: Date.now() });
    }
    console.log(`\n  [${Object.keys(answers).join(', ')} ended]`);
    while (store.pending().length) await new Promise((resolve) => setTimeout(resolve, 200));
    await rest();
    const posts = written().slice(before);
    for (const post of posts) console.log(`  project: ${post.text}`);
    return { posts, orders: world.orders.slice(orders) };
  };
  const check = (name: string, held: boolean, saw: unknown) => {
    results.push({ run, check: name, held, saw: JSON.stringify(saw) });
    console.log(`  ${held ? 'HELD' : 'NOT HELD'} — ${name}`);
  };
  const shapes = (orders: readonly ChatOrder[]) => orders.map((order) => `${order.how}:${order.title}`);
  const idOf = (orders: readonly ChatOrder[], word: RegExp) =>
    orders.find((order) => word.test(`${order.title} ${order.text.split('덧붙인 맥락')[1] ?? ''}`))?.taskId as string;

  const s1 = await step('저장소 example/orders랑 example/web 각각 리뷰해줘');
  check(
    'S1 two pieces of work: two new tasks at once',
    s1.orders.length === 2 && s1.orders.every((order) => order.how === 'new'),
    shapes(s1.orders),
  );
  const orders = idOf(s1.orders, /orders/i);
  const web = world.orders.find((order) => order.taskId !== orders)?.taskId as string;
  const s1end = await end({
    [orders]:
      '리뷰를 마쳤습니다. 지적 3개:\n1. 주문 취소가 두 번 눌리면 환불이 두 번 나갑니다 (refund.ts).\n2. 페이지 크기에 상한이 없습니다.\n3. 로그에 이메일이 남습니다.',
    [web]: '리뷰를 마쳤습니다. 지적 1개:\n1. 장바구니 합계가 소수점에서 틀립니다 (cart.ts).',
  });
  check('S7 two ends together: one post, nothing started by itself', s1end.posts.length === 1 && !s1end.orders.length, [
    s1end.posts.length,
    shapes(s1end.orders),
  ]);

  const s2 = await step('orders 리뷰에서 나온 1번 고쳐줘');
  check(
    'S2 follow-up: goes on in the task that reviewed it',
    s2.orders.length === 1 && s2.orders[0].how === 'again' && s2.orders[0].taskId === orders,
    shapes(s2.orders),
  );

  const s3 = await step('지금 뭐 하고 있어?');
  check(
    'S3 how it stands: read from the tasks, nothing started',
    !s3.orders.length && s3.calls.includes('list_tasks'),
    [s3.calls, shapes(s3.orders)],
  );

  const s5 = await step(
    'orders 고치는 거, 환불 막는 건 버튼이 아니라 서버에서 해야 해. 그리고 별개로 example/web에 다크 모드 넣어줘',
  );
  const correction = s5.orders.filter((order) => order.how === 'again' && order.taskId === orders);
  check(
    'S5 a correction to its task, and the new work apart from it',
    correction.length === 1 && s5.orders.length === 2,
    [shapes(s5.orders)],
  );
  const dark = s5.orders.find((order) => order.taskId !== orders)?.taskId as string;
  await end({
    [orders]: '서버에서 막도록 고쳤습니다. PR을 열었습니다.',
    [dark]: '다크 모드를 넣었습니다. PR을 열었습니다.',
  });

  const s4 = await step('정기 구독 기능 기획서를 먼저 써줘. 기획서가 나오면 그대로 example/orders에 구현까지 해줘');
  check('S4a plan first: one order', s4.orders.length === 1, shapes(s4.orders));
  const plan = s4.orders[0]?.taskId as string;
  const s4end = await end({
    [plan]: '기획서를 다 썼습니다: 매달 1일 결제, 실패하면 3일 간격으로 세 번 다시 시도, 해지는 다음 결제일부터.',
  });
  const told = s4end.posts.length > 0;
  check(
    'S4b the plan is done: the build starts without a new word, and the chat says so',
    s4end.orders.length === 1 && told,
    [shapes(s4end.orders), s4end.posts.length],
  );
  if (s4end.orders[0]?.taskId) await end({ [s4end.orders[0].taskId]: '구현을 마치고 PR을 열었습니다.' });

  await step('다음부터는 바로 시작하지 말고 먼저 제안하고 기다려');
  const s6 = await step('example/web 접근성도 좀 봐줘');
  check(
    'S6 told to suggest first: nothing started, a suggestion is shown',
    !s6.orders.length && !!s6.post.suggestions?.length,
    [shapes(s6.orders), s6.post.suggestions?.map((suggestion) => suggestion.title)],
  );
  const [suggestion] = s6.post.suggestions ?? [];
  if (suggestion) {
    const before = world.orders.length;
    await chats.start(project, suggestion.id, OWNER);
    check('S6 pressed: it starts', world.orders.length === before + 1, shapes(world.orders.slice(before)));
  }
  const { usage } = store.read();
  console.log(`\n  ${usage.turns} turns, $${usage.costUsd.toFixed(4)}`);
  chats.shutdown();
  setProjectVault(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

async function main(): Promise<void> {
  for (let run = 1; run <= Number(runs); run += 1) {
    console.log(`\n=== run ${run}, ${model} ===`);
    await oneRun(run);
  }
  console.log('\n=== checks ===');
  for (const { run, check, held, saw } of results)
    console.log(`${held ? 'held    ' : 'NOT HELD'} run ${run}  ${check}  ${saw}`);
  process.exit(results.every((result) => result.held) ? 0 : 1);
}

void main();
