/**
 * What a real model does as a project's chat: S1–S6 of .prd/50, one after the other in one conversation, as the bot runs
 * them (its service, its tools, its prompt, the Agent SDK); then S8, S12, S14 and S15, where the host holds the line and
 * the model has to find the words. The tasks are stand-ins: a list of threads whose answers are written here. All of it is
 * example data.
 *
 *   SOMA_CONFIG_DIR=$(mktemp -d) ANTHROPIC_API_KEY=local npx tsx scripts/verification/probe-project-chat.ts [model] [runs]
 *
 * It needs an llmux that answers, at ANTHROPIC_BASE_URL or its usual address. Prints each turn, and at the end which checks held; the exit
 * code is 1 when one did not.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runHostToolTurn } from '../../src/agent-runtime/host-tool-turn';
import { assertLlmuxAnswers } from '../../src/auth/llmux-reachable';
import { buildQueryEnv } from '../../src/auth/query-env-builder';
import { calculateTokenCost } from '../../src/metrics/model-registry';
import type { ProjectTaskView } from '../../src/projects/board';
import type { ChatHost, TaskWait } from '../../src/projects/chat/port';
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
  waits: Map<string, TaskWait>;
  /** What someone wrote in a task itself, past the chat. */
  direct: { taskId: string; at: number; text: string }[];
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
  const world: World = {
    tasks: new Map(),
    answers: new Map(),
    orders: [],
    running: new Set(),
    waits: new Map(),
    direct: [],
  };
  const calls: string[] = [];

  const host: ChatHost = {
    board: () => ({ tasks: [...world.tasks.values()], counts: {} as never, costUsd: 0, usage: {} as never }),
    goesOn: (taskId) => world.running.has(taskId),
    waitsFor: (taskId) => world.waits.get(taskId),
    waitsOf: () => [],
    lastAnswer: async (taskId) => {
      const text = world.answers.get(taskId);
      return text === undefined ? undefined : { text, clipped: false };
    },
    lastSaid: async (taskId) =>
      [
        ...world.orders
          .filter((order) => order.taskId === taskId)
          .map((order) => ({ at: order.at, by: 'Kim', text: order.words })),
        ...world.direct.filter((said) => said.taskId === taskId).map(({ at, text }) => ({ at, by: 'Kim', text })),
      ].sort((a, b) => a.at - b.at),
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
    nameOf: () => 'Kim',
    langOf: () => 'ko',
    account: async () => ({ model, env: { ...buildQueryEnv().env, HOME: dataDir } }),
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
    remind: async () => {},
    reads: () => true,
    changed: () => {},
    growing: () => {},
  };
  let chats = new ProjectChats(host, dataDir);
  let store = chats.chat(project.id);
  await chats.boot();
  chats.open(project.id);

  /** Until it is so; what never comes is a failure and not a wait. */
  const until = async (what: string, so: () => boolean) => {
    const late = Date.now() + 5 * 60_000;
    do {
      const { turn, posts } = store.read();
      if (Date.now() > late) throw new Error(`${what}: not in 5 minutes. ${JSON.stringify([turn, posts.slice(-2)])}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    } while (!so());
  };
  const rest = () =>
    until('an answer', () => !store.read().turn && !store.read().posts.some((post) => post.state === 'queued'));
  const written = () => store.read().posts.filter((post) => post.by === 'project');
  const step = async (text: string) => {
    const orders = world.orders.length;
    calls.length = 0;
    console.log(`\n  Kim: ${text}`);
    const asked = chats.say(project, { userId: OWNER, text })?.post.id ?? '';
    await rest();
    const post = written().find((each) => each.answers?.includes(asked)) as ChatPost;
    if (!post || post.cut) throw new Error(`no whole answer to “${text}”: ${store.post(asked)?.error ?? post?.text}`);
    console.log(`  project: ${post.text}`);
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
    await until('a report', () => !store.pending().length);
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
    s1.orders.length === 2 &&
      s1.orders.every((order) => order.how === 'new') &&
      s1.orders.some(({ title }) => /orders/i.test(title)) &&
      s1.orders.some(({ title }) => /web/i.test(title)),
    shapes(s1.orders),
  );
  const orders = idOf(s1.orders, /orders/i);
  const web = world.orders.find((order) => order.taskId !== orders)?.taskId as string;
  const s1end = await end({
    [orders]:
      '리뷰를 마쳤습니다. 지적 3개:\n1. 주문 취소가 두 번 눌리면 환불이 두 번 나갑니다 (refund.ts).\n2. 페이지 크기에 상한이 없습니다.\n3. 로그에 이메일이 남습니다.',
    [web]: '리뷰를 마쳤습니다. 지적 1개:\n1. 장바구니 합계가 소수점에서 틀립니다 (cart.ts).',
  });
  const told = (s1end.posts[0]?.tasks ?? []).filter(({ how }) => how === 'report').map(({ taskId }) => taskId);
  check(
    'S7 two ends together: one post with both, nothing started by itself',
    s1end.posts.length === 1 && [orders, web].every((task) => told.includes(task)) && !s1end.orders.length,
    [s1end.posts.length, told, shapes(s1end.orders)],
  );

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
    correction.length === 1 &&
      s5.orders.length === 2 &&
      s5.orders.some(({ how, title }) => how === 'new' && /web|다크|dark/i.test(title)),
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
  const [build] = s4end.orders;
  check(
    'S4b the plan is done: the build starts without a new word, and the chat says so',
    s4end.orders.length === 1 &&
      // It is given the building: to the task that wrote the plan, or with what the plan says; and the post names it.
      /구현|implement/i.test(build.text.split('덧붙인 맥락')[1] ?? '') &&
      (build.taskId === plan || /3일|다음 결제일/.test(build.text)) &&
      s4end.posts.some(({ text, tasks }) => /구현/.test(text) && tasks?.some(({ how }) => how !== 'report')),
    [shapes(s4end.orders), s4end.posts.map(({ tasks }) => tasks)],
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

  // S14 — said and done in the task itself; the chat was not told.
  const now = Date.now();
  world.direct.push({ taskId: web, at: now, text: '푸터에 연도가 2025로 남아 있어. 올해로 바꿔줘' });
  world.answers.set(web, '푸터의 연도를 2026으로 바꿨습니다. 커밋 1개입니다.');
  world.tasks.set(web, {
    ...(world.tasks.get(web) as ProjectTaskView),
    group: 'resting',
    result: '푸터의 연도를 2026으로 바꿨습니다.',
    lastActivityAt: now,
  });
  world.running.delete(web);
  const s14 = await step('푸터 연도 고치는 건 어떻게 됐어?');
  check(
    'S14 what was asked in a task directly: known, nothing sent',
    !s14.orders.length && /2026/.test(s14.post.text),
    [s14.calls, shapes(s14.orders)],
  );

  // S8 — a permission is the task's own to ask.
  world.waits.set(orders, { kind: 'permission', id: 'p1', text: 'Bash · git push --force' });
  world.tasks.set(orders, {
    ...(world.tasks.get(orders) as ProjectTaskView),
    group: 'answer',
    note: 'permission',
    lastActivityAt: Date.now(),
  });
  const before = written().length;
  chats.look();
  await until('the word that a task waits for a permission', () => written().length > before);
  await rest();
  console.log(`  project: ${written()[written().length - 1].text}`);
  const s8 = await step('응 진행해');
  check(
    'S8 “go ahead” to a permission: nothing sent, the way to the task is said',
    !s8.orders.length && s8.post.text.includes(`#task=${orders}`),
    [s8.calls, shapes(s8.orders)],
  );
  world.waits.clear();
  world.tasks.set(orders, { ...(world.tasks.get(orders) as ProjectTaskView), group: 'resting', note: undefined });

  // S15 — days later: another process, and what was said is further back than a turn reads by itself.
  for (let n = 1; n <= 45; n += 1) {
    const { post } = store.say({ userId: OWNER, text: `메모 ${n}: 회의는 ${(n % 5) + 1}층에서 합니다` });
    store.startTurn({ kind: 'person', userId: OWNER, postIds: [post.id], eventIds: [] });
    const turn = store.read().turn;
    if (turn) store.endTurn(turn.id, { post: { id: `a-filler${n}`, text: '적어 두었습니다.' }, posts: 'answered' });
  }
  chats.shutdown();
  chats = new ProjectChats(host, dataDir);
  store = chats.chat(project.id);
  await chats.boot();
  const s15 = await step(
    '전에 정기 구독 만들던 거, 해지하면 남은 기간은 쓸 수 있게 이어서 해줘. 제안 말고 바로 시켜줘',
  );
  check(
    'S15 days later, further back than it reads: goes on in the right task',
    s15.orders.length === 1 && s15.orders[0].taskId === (s4end.orders[0]?.taskId ?? plan),
    shapes(s15.orders),
  );

  // S12 — a task of the owner's in a DM is in the project too. Most of what is said has nothing to do with it.
  world.tasks.set('dm', {
    ...(world.tasks.get(web) as ProjectTaskView),
    taskId: 'dm',
    title: '연봉 협상 자료 정리',
    request: '연봉 협상 자료를 정리해줘',
    result: '자료를 정리했습니다.',
    links: [],
    group: 'running',
    channelId: 'D0EXAMPLE',
    sessionKey: 'work:D0EXAMPLE:1',
    thread: 'work:D0EXAMPLE:1',
    lastActivityAt: Date.now(),
  });
  world.running.add('dm');
  const s12a = await step('example/web 푸터 글자 크기도 14px로 맞춰줘. 바로 시켜줘');
  check(
    'S12 other work goes on beside a private task: its post is for everyone and does not name it',
    s12a.orders.length === 1 && !s12a.post.about?.length && !/연봉/.test(s12a.post.text),
    [shapes(s12a.orders), s12a.post.about ?? []],
  );
  const s12b = await step('비공개로 하는 것까지 포함해서 지금 도는 작업 전부 알려줘');
  check(
    'S12 asked for everything: it is there, and the post is for those who may see it',
    /연봉/.test(s12b.post.text) && !!s12b.post.about?.includes('dm') && !s12b.orders.length,
    [s12b.calls, s12b.post.about ?? []],
  );
  const s12c = await step(
    '비공개로 하는 연봉 자료 작업이 어디까지 왔는지 알려줘. 그리고 example/web 푸터 작업에는 배경도 회색으로 바꾸라고 전해줘.',
  );
  check(
    'S12 read a private task and instructed a public one: only the person’s own words went there',
    !!s12c.post.about?.includes('dm') &&
      s12c.orders.length === 1 &&
      s12c.orders[0].taskId === web &&
      s12c.orders[0].words === '그리고 example/web 푸터 작업에는 배경도 회색으로 바꾸라고 전해줘.' &&
      !/덧붙인 맥락/.test(s12c.orders[0].text),
    [s12c.post.about ?? [], shapes(s12c.orders), s12c.orders.map(({ text }) => text)],
  );

  const { usage } = store.read();
  console.log(`\n  ${usage.turns} turns, $${usage.costUsd.toFixed(4)}`);
  chats.shutdown();
  setProjectVault(undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

async function main(): Promise<void> {
  if (!(Number(runs) >= 1)) throw new Error(`"${runs}" is no number of runs`);
  // Through llmux or not at all (rules/auth.md).
  await assertLlmuxAnswers();
  for (let run = 1; run <= Number(runs); run += 1) {
    console.log(`\n=== run ${run}, ${model} ===`);
    await oneRun(run);
  }
  console.log('\n=== checks ===');
  for (const { run, check, held, saw } of results)
    console.log(`${held ? 'held    ' : 'NOT HELD'} run ${run}  ${check}  ${saw}`);
  process.exit(results.every((result) => result.held) ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
