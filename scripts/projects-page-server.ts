/**
 * The project pages on a real dashboard server, for looking at them in a browser and for screenshots: the real web
 * server, routes, session registry and project vault (scratch data directory), with a person whose project has a task
 * in every group, one the bot was killed in and a closed one to open again, cron jobs and what it used, and someone else
 * who asks to add to it (`signInOther`).
 *
 * The project's chat is the real one with the bot's own host (`createChatHost`); the threads are stand-ins: a task it
 * starts or instructs works for `TASK_MS` (6 s) and answers with a line of its own. The chat thinks with `CHAT_MODEL`
 * through the llmux at `ANTHROPIC_BASE_URL`; without it a small script answers, and nothing leaves the machine.
 * `ASKS=1`: a line on stdin, `{"title":…,"question":…,"choices":[…],"stakes":…,"reversible":…}`, lets that task ask it.
 * `SOMA_PAGE_LANG=en` (or `ko`): the language the people read; without it, what they chose last on the page.
 *
 * Run from the repo root (it prints `READY {…}` with a sign-in URL and the ids once it listens):
 *   SOMA_CONFIG_DIR=$(mktemp -d) CONVERSATION_VIEWER_PORT=33991 CONVERSATION_VIEWER_TOKEN=tok \
 *   DASHBOARD_JWT_SECRET=secret npx tsx scripts/projects-page-server.ts
 */

import { randomUUID } from 'node:crypto';
import { useScratchFolder } from './scratch-folder';

const OWNER = 'U0PROJECTS';
const OTHER = 'U0SOMEONE';

async function main() {
  useScratchFolder();
  // The English catalogs, as src/index.ts loads them: an en cookie sees the page in English.
  await import('@soma/common/i18n-en');
  const { parseDisplayLang } = await import('@soma/common/i18n');
  const { SessionRegistry } = await import('../src/session-registry');
  const dashboard = await import('../src/conversation/dashboard');
  const webServer = await import('../src/conversation/web-server');
  const { issueSlackToken } = await import('../src/conversation/oauth');
  const { NEW_TASK_LIMITS } = await import('../src/conversation/new-task');
  const { userSettingsStore } = await import('../src/user-settings-store');
  const { projectVault } = await import('../src/projects/vault');
  const { joinNewCard, recordProjectTask } = await import('../src/projects/task');
  const { setTaskSessions } = await import('../src/projects/lifecycle');
  const { openRecordedTurn, settleCutTurns, startedTurn } = await import('../src/projects/cut-turns');
  const { reopenProjectTask, setTaskReviver } = await import('../src/projects/reopen');
  const { upsertChannel } = await import('../src/channel-registry');
  const { buildThreadPermalink, setSlackWorkspaceUrl } = await import('../src/turn-notifier');

  setSlackWorkspaceUrl('https://acme.slack.com/');
  // workspace is a public channel, the other two are private.
  for (const [id, name, repos] of [
    ['C0PAYMENTS', 'checkout', ['acme/checkout']],
    ['C0DOCS', 'docs', ['acme/docs']],
    ['C0GENERAL', 'workspace', []],
  ] as const) {
    upsertChannel({
      id,
      name,
      topic: repos.map((repo) => `https://github.com/${repo}`).join(' '),
      isPrivate: id !== 'C0GENERAL',
    });
  }

  for (const user of [OWNER, OTHER]) {
    userSettingsStore.setUserProjects(user, true);
    const lang = parseDisplayLang(process.env.SOMA_PAGE_LANG);
    if (lang) userSettingsStore.setUserDisplayLanguage(user, lang);
  }
  const vault = projectVault();
  const make = (input: Parameters<typeof vault.create>[1], owner = OWNER) => {
    const made = vault.create(owner, input);
    if (!made.ok) throw new Error(made.message);
    return made.project;
  };
  const project = make({
    name: '결제 화면 새로 만들기',
    goal: '결제 화면을 세 단계에서 한 단계로 줄이고, 12월 안에 전체 사용자에게 연다.',
    instructions:
      '- 화면을 바꾸는 PR에는 바꾸기 전과 후의 스크린샷을 넣는다.\n- 결제 금액을 다루는 코드는 테스트를 먼저 쓴다.\n- 사용자에게 보이는 글은 해요체로 쓴다.\n- 디자인 토큰만 쓰고 색을 직접 적지 않는다.',
    channelId: 'C0PAYMENTS',
    repo: 'acme/checkout',
    model: 'opus',
    effort: 'high',
  });
  const empty = make({ name: '문서 정리', goal: '' });
  const shelved = make({ name: '로그인 개편', goal: '소셜 로그인 세 가지를 붙인다.' });
  vault.setArchived(shelved.id, true);
  const theirs = make({ name: '사내 위키 옮기기', goal: '흩어진 문서를 한 곳에 모은다.' }, OTHER);

  const registry = new SessionRegistry();
  dashboard.setDashboardSessionAccessor(() => registry.getAllSessions());
  const names: Record<string, string> = { [OWNER]: '김하늘', [OTHER]: '이도윤' };
  for (const [user, name] of Object.entries(names)) userSettingsStore.setUserSlackDisplayName(user, name);
  const layer = (additions: number, deletions: number) => ({ files: [], filesChanged: 3, additions, deletions });
  let n = 0;
  const task = (
    title: string,
    set: (session: ReturnType<typeof registry.createSession>) => void,
    hoursAgo = 1,
    { owner, projectId, channel, letInBy }: { owner: string; projectId: string; channel: string; letInBy?: string } = {
      owner: OWNER,
      projectId: project.id,
      channel: 'C0GENERAL',
    },
  ) => {
    n += 1;
    const threadTs = `1760000${String(n).padStart(3, '0')}.000100`;
    const session = registry.createSession(owner, names[owner], channel, threadTs, 'claude-opus-4-6');
    const key = registry.getSessionKey(channel, threadTs);
    session.sessionId = `00000000-0000-4000-8000-000000000${String(n).padStart(3, '0')}`;
    session.initialInstruction = `${title}. 기존 동작은 그대로 두고 진행해줘`;
    session.title = title;
    session.lastActivity = new Date(Date.now() - hoursAgo * 3_600_000);
    session.activityState = 'idle';
    session.taskUsage = {
      costUsd: 0.4 * n,
      inputTokens: 9_000 * n,
      outputTokens: 61_000 * n,
      cacheCreateTokens: 540_000 * n,
      cacheReadTokens: 11_800_000 * n,
    } as never;
    const refused = joinNewCard(session, key, {
      projectId,
      speaker: owner,
      request: session.initialInstruction,
      letInBy,
    });
    if (refused) throw new Error(refused.text);
    set(session);
    recordProjectTask(session, key);
    return { session, key, taskId: session.taskId as string };
  };
  const pr = (number: number, status: string) => ({
    pr: {
      url: `https://github.com/acme/checkout/pull/${number}`,
      type: 'pr',
      provider: 'github',
      label: `#${number}`,
      status,
    },
  });

  task('쿠폰 입력란을 결제 화면에 합치기', (s) => {
    s.activityState = 'waiting';
    s.actionPanel = {
      channelId: s.channelId,
      userId: OWNER,
      waitingForChoice: true,
      pendingQuestion: {
        type: 'user_choice',
        question: '쿠폰과 포인트를 같이 쓸 수 있게 할까요?',
        askId: 'ask-1',
        choices: [
          { id: '1', label: '같이 쓴다' },
          { id: '2', label: '하나만 쓴다' },
        ],
      } as never,
    };
  });
  const asks = task('배송 메모 저장하기', (s) => {
    s.activityState = 'working';
  });
  const { PERMISSION_PROMPT_KIND, sharedStore } = await import('somalib/permission/shared-store');
  await sharedStore.storePendingApproval('approval_example', {
    kind: PERMISSION_PROMPT_KIND,
    tool_name: 'Bash',
    input: { command: 'npm publish --dry-run' },
    channel: asks.session.channelId,
    thread_ts: asks.session.threadTs,
    user: OWNER,
    created_at: Date.now(),
    expires_at: Date.now() + 86_400_000,
  });
  task(
    '주소 검색 오류 고치기',
    (s) => {
      s.lastTurnError = { at: Date.now(), text: 'API Error: 529 overloaded' };
    },
    2,
  );
  task(
    '결제 요약 카드 만들기',
    (s) => {
      s.links = pr(128, 'open') as never;
      const url = 'https://github.com/acme/checkout/pull/128';
      s.codeChanges = {
        prs: [{ url, state: 'open', additions: 1240, deletions: 310 }],
        layers: { committed: layer(0, 0), uncommitted: layer(0, 0) },
      } as never;
      s.executiveSummary = { tldr: ['결제 요약 카드를 만들고 PR 128을 열었습니다'] } as never;
    },
    3,
  );
  task(
    '결제 단계 한 화면으로 합치기',
    (s) => {
      s.activityState = 'working';
    },
    0,
  );
  const decided = task(
    '카드사별 할부 규칙 조사',
    (s) => {
      s.executiveSummary = { tldr: ['카드사 7곳의 할부 규칙을 표로 정리했습니다'] } as never;
    },
    20,
  );
  task(
    '금액 계산을 서버로 옮기기',
    (s) => {
      s.links = pr(121, 'merged') as never;
      s.executiveSummary = { tldr: ['금액 계산을 서버로 옮기고 PR 121을 병합했습니다'] } as never;
    },
    30,
  );
  const old = task(
    '결제 화면 현재 상태 정리',
    (s) => {
      s.conversationId = 'conv-page-old';
      s.executiveSummary = { tldr: ['세 단계 화면의 이탈 지점을 정리했습니다'] } as never;
    },
    72,
  );
  registry.terminateSession(old.key);
  const cut = task('환불 규칙 정리', () => {}, 4);
  openRecordedTurn(cut.taskId, startedTurn({ user: OWNER, text: '부분 환불 규칙도 표에 넣어 줘' }));
  settleCutTurns();

  task(
    '검색 색인 옮기기',
    (s) => {
      s.activityState = 'working';
    },
    0,
    { owner: OTHER, projectId: theirs.id, channel: 'C0GENERAL' },
  );

  // Cron jobs: the owner's own, with a run in its past, and someone else's that waits for the owner.
  const { CronStorage } = await import('somalib/cron/cron-storage');
  const { DATA_DIR } = await import('../src/env-paths');
  const crons = new CronStorage(`${DATA_DIR}/projects-page-crons.json`);
  const cronOf = (id: string) => crons.getAll().find((job) => job.id === id);
  const job = { channel: 'C0GENERAL', threadTs: null, projectId: project.id, mode: 'fastlane' as const };
  if (!crons.getAll().length) {
    const morning = '어제 합친 PR을 훑어보고, 결제 화면 문서에 빠진 것이 있으면 정리해 줘';
    crons.addJob({ ...job, name: 'docs', owner: OWNER, expression: '0 0 * * 1-5', prompt: morning });
    const weekly = '매주 카드사 공지를 확인해서\n할부 규칙 표가 달라졌는지 알려 줘';
    crons.addJob({ ...job, name: 'cards', owner: OTHER, expression: '30 1 * * 1', prompt: weekly });
  }
  dashboard.setDashboardCronSource({
    listJobs: () => crons.getAll(),
    listHistory: () => [
      {
        jobId: crons.getAll()[0]?.id ?? '',
        jobName: 'docs',
        executedAt: new Date(Date.now() - 20 * 3_600_000).toISOString(),
        status: 'success',
        executionPath: 'new_thread',
      },
    ],
    getJob: cronOf,
    updateJob: (id, patch, by) => {
      const found = cronOf(id);
      return found ? crons.updateJob(found.owner, found.name, patch, by) : null;
    },
    deleteJob: (id) => {
      const found = cronOf(id);
      return !!found && crons.removeJob(found.owner, found.name);
    },
    runJob: async (id) => ({ ok: true, message: `ran ${id}` }),
    addJob: (added) => crons.addJob(added),
    setLetIn: (id, by) => crons.setLetIn(id, by),
    removeOfProject: (id) => crons.removeOfProject(id),
    notify: async (user, text) => console.log(`DM ${JSON.stringify({ user, text })}`),
  });

  // An ordinary task, for 프로젝트에 넣기 on the board.
  const loose = registry.createSession(OWNER, 'Owner', 'C0PAYMENTS', '1760000999.000100', 'claude-opus-4-6');
  loose.sessionId = '00000000-0000-4000-8000-000000000999';
  loose.title = '영수증 메일 문구 고치기';
  loose.lastActivity = new Date();

  const memory = vault.memory(project.id);
  const from = { type: 'task', taskId: decided.taskId } as const;
  const mine = { type: 'user', userId: OWNER } as const;
  const must = <T extends { ok: boolean }>(result: T) => {
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result as Extract<T, { ok: true }>;
  };
  const step = must(
    memory.add(from, {
      kind: 'decision',
      title: '결제는 한 화면에서 끝낸다',
      body: '세 단계 화면에서 이탈이 41%였다. 주소, 수단, 확인을 한 화면에 둔다.',
    }),
  ).item;
  must(memory.pin(step.id, step.rev, true));
  must(memory.add(mine, { kind: 'decision', title: '쿠폰은 결제 버튼 바로 위에 둔다', body: '' }));
  const fact = must(
    memory.add(from, {
      kind: 'fact',
      title: '카드사별 할부 규칙 표',
      body: '무이자는 카드사 7곳 중 4곳만 5만 원부터. 나머지는 할부 이자가 붙는다.\n표는 docs/installments.md에 있다.',
    }),
  ).item;
  must(
    memory.edit(from, fact.id, fact.rev, {
      body: '무이자는 카드사 8곳 중 5곳이 5만 원부터. 나머지는 할부 이자가 붙는다.\n표는 docs/installments.md에 있다.',
    }),
  );
  must(
    memory.add(from, {
      kind: 'fact',
      title: '주소 검색 API는 분당 60번까지',
      body: '넘으면 429가 온다. 입력을 300ms 모아서 보낸다.',
    }),
  );
  const gone = must(
    memory.add(from, { kind: 'fact', title: '테스트 카드 번호 목록', body: '결제사 개발 문서의 표를 쓴다.' }),
  ).item;
  must(memory.remove(mine, gone.id, gone.rev));
  memory.edit(
    from,
    step.id,
    memory.get(step.id)?.rev ?? 0,
    {
      title: '결제는 한 화면에서 끝내되 주소는 접어 둔다',
      body: '주소가 저장된 사용자가 82%다. 접어 두면 화면이 더 짧다.',
    },
    '저장된 주소가 있는 사용자가 많다',
  );
  memory.propose(decided.taskId, {
    target: 'instructions',
    action: 'append',
    text: '- 할부 개월 수는 서버가 준 목록만 보여 준다.',
    reason: '카드사마다 규칙이 다르고 자주 바뀐다',
  });

  setTaskSessions({
    keyOf: (taskId) => {
      const session = registry.getSessionByTaskId(taskId);
      return session?.channelId ? registry.getSessionKey(session.channelId, session.threadTs) : undefined;
    },
    halt: (key) => {
      const session = registry.getSessionByKey(key);
      if (session) session.activityState = 'idle';
      dashboard.broadcastSessionUpdate();
    },
  });
  setTaskReviver({
    revive: (key) => registry.reviveSession(key),
    restore: (archived) => registry.restoreArchivedSession(archived, `/tmp/${OWNER}/session_1`),
    taskIdAt: (key) => registry.getSessionByKey(key)?.taskId,
  });
  dashboard.setDashboardCommandHandler(async (key, message, _files, _by, clientRef) => {
    console.log(`COMMAND ${JSON.stringify({ key, message })}`);
    await works(key, message, clientRef);
  });
  const newTasks = {
    context: async () => ({
      models: [
        { nickname: 'opus', model: 'claude-opus-4-6', label: 'Opus', effortLevels: ['low', 'medium', 'high', 'max'] },
        { nickname: 'sonnet', model: 'claude-sonnet-4-6', label: 'Sonnet', effortLevels: ['low', 'medium', 'high'] },
      ],
      defaultModel: 'opus',
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'medium',
      channels: [
        { id: 'C0PAYMENTS', name: 'checkout', repos: ['acme/checkout'] },
        { id: 'C0DOCS', name: 'docs', repos: ['acme/docs'] },
        { id: 'C0GENERAL', name: 'workspace', repos: [] },
      ],
      defaultChannelId: 'C0GENERAL',
      membershipUnknown: false,
      autogoalDefault: false,
      usage: { scope: 'shared-pool', source: null, fetchedAt: null },
      limits: NEW_TASK_LIMITS,
    }),
    start: async (userId: string, submission: import('../src/conversation/new-task').NewTaskSubmission) => {
      const { projectOrder, prompt } = submission;
      console.log(`NEW_TASK ${JSON.stringify({ title: projectOrder?.title, prompt })}`);
      const made = task(
        projectOrder?.title ?? prompt.slice(0, 60),
        (s) => {
          s.activityState = 'working';
          s.initialInstruction = prompt;
          s.taskUsage = undefined;
        },
        0,
        {
          owner: userId,
          projectId: submission.projectId ?? project.id,
          channel: 'C0GENERAL',
          letInBy: projectOrder?.letInBy,
        },
      );
      await works(made.key, prompt, projectOrder?.id);
      return {
        status: 'running',
        channel: submission.channelId,
        threadTs: made.session.threadTs,
        sessionKey: made.key,
        permalink: buildThreadPermalink('C0GENERAL', made.session.threadTs as string) ?? undefined,
      } as never;
    },
  };
  dashboard.setDashboardNewTaskProvider(newTasks as never);

  // ── The chat ──
  const recorder = await import('../src/conversation/recorder');
  const { boardsOnce } = await import('../src/conversation/project-views');
  const { createChatHost } = await import('../src/projects/chat/host');
  const { ProjectChats } = await import('../src/projects/chat/service');
  const { projectChatChanged, setProjectChats } = await import('../src/projects/chat/active');
  const { callOf, leaveFor, press, tellProjectChat } = await import('../src/projects/chat/wire');
  const { getArtifactStore } = await import('../src/conversation/artifacts');
  const { setOutsideSessions, takeIn, takeOut, tasksOutside } = await import('../src/projects/outside');
  setOutsideSessions(() => registry.getAllSessions());
  dashboard.setDashboardTitleWriter((key, title) => registry.updateSessionTitleByKey(key, title));
  const { runHostToolTurn } = await import('../src/agent-runtime/host-tool-turn');
  const { calculateTokenCost } = await import('../src/metrics/model-registry');
  const { assertLlmuxAnswers } = await import('../src/auth/llmux-reachable');
  const { buildQueryEnv } = await import('../src/auth/query-env-builder');
  const { InstructionApprovals, setInstructionApprovals } = await import('../src/instruction-approval');
  const approvals = new InstructionApprovals({
    storeFile: `${DATA_DIR}/projects-page-asks.json`,
    getSession: (key) => registry.getSessionByKey(key),
    saveSessions: () => {},
    isTrusted: () => false,
    trust: () => {},
    release: async () => {},
    broadcast: () => dashboard.broadcastSessionUpdate(),
  });
  setInstructionApprovals(approvals);
  dashboard.setDashboardInstructionApprovals(approvals);

  const finals = new Map<string, string>();
  const TASK_MS = Number(process.env.TASK_MS || 6_000);
  const saidOf = (title: string, text: string): string => {
    if (!/리뷰/.test(title) || !/리뷰해/.test(text)) {
      return `${title} 작업을 마쳤습니다. 바꾼 것 두 가지:\n1. 요청한 부분을 고쳤습니다.\n2. 테스트를 더해 모두 통과합니다.`;
    }
    const found = /web/i.test(title)
      ? '1. 장바구니 합계가 소수점에서 틀립니다 (cart.ts).'
      : '1. 주문 취소가 두 번 눌리면 환불이 두 번 나갑니다 (refund.ts).\n2. 주문 목록의 페이지 크기에 상한이 없습니다.';
    return `리뷰를 마쳤습니다. 코드는 바꾸지 않았습니다. 찾은 것:\n${found}`;
  };
  /** The answers on their way, by the session: a stop calls them off. */
  const answers = new Map<string, NodeJS.Timeout>();
  /** A stand-in for the agent in a thread: it takes the message, works for a while and answers. */
  async function works(key: string, text: string, clientRef?: string): Promise<void> {
    const session = registry.getSessionByKey(key);
    if (!session) return;
    session.conversationId ??= recorder.createConversation(
      session.channelId,
      session.threadTs ?? '',
      session.ownerId,
      session.ownerName ?? '',
      session.title,
    );
    const conversationId = session.conversationId as string;
    recorder.recordUserTurn(conversationId, text, session.ownerName, session.ownerId, undefined, { clientRef });
    session.activityState = 'working';
    session.actionPanel = undefined;
    session.lastActivity = new Date();
    recordProjectTask(session, key);
    dashboard.broadcastSessionUpdate();
    clearTimeout(answers.get(key));
    const answer = setTimeout(() => {
      const said = saidOf(session.title ?? '', text);
      finals.set(conversationId, said);
      recorder.recordAssistantTurn(conversationId, said);
      session.activityState = 'idle';
      session.executiveSummary = { tldr: [said.split('\n')[0]] } as never;
      session.lastActivity = new Date();
      recordProjectTask(session, key);
      dashboard.broadcastSessionUpdate();
      tellProjectChat(session, { outcome: 'completed' });
    }, TASK_MS);
    answers.set(key, answer.unref());
  }

  type Think = Parameters<Parameters<typeof createChatHost>[0]['think']>[0];
  const model = process.env.CHAT_MODEL;
  /** Without a model: enough to see the page move. */
  async function scripted({ tools, content, onText, server }: Think) {
    if (server === 'reader') {
      // The second reading of a person's words: a question orders nothing, anything else all that was named.
      const { message, operations } = JSON.parse((content[0] as { text: string }).text);
      const yes = !/\?|정리할 만한/.test(JSON.stringify(message));
      const one = { why: yes ? 'they say so' : 'they only ask', yes, says: Object.keys(message).map(Number), if: null };
      const found = Object.fromEntries(Object.keys(operations).map((at) => [at, one]));
      return { end: 'done' as const, text: JSON.stringify(found) };
    }
    const pause = () => new Promise((resolve) => setTimeout(resolve, 700));
    const use = async (name: string, args: Record<string, unknown>) => {
      await tools.find((tool) => tool.name === name)?.run(args);
      await pause();
    };
    const last = content.map((block) => (block.type === 'text' ? block.text : '')).slice(-1)[0] ?? '';
    const first = async (name: string, args: Record<string, unknown>, title = ''): Promise<string | undefined> => {
      const said = await tools.find((tool) => tool.name === name)?.run(args);
      const found: { id: string; title: string }[] = JSON.parse(said?.text ?? '{}').tasks ?? [];
      return (found.find((each) => each.title.includes(title)) ?? found[0])?.id;
    };
    const act = (act: string, id: string | undefined, because: string, more = {}) =>
      use('act_on_tasks', { act, tasks: id ? [id] : [], because, ...more });
    await use('list_tasks', { words: '' });
    let text =
      '지금은 결제 단계 합치기가 진행 중이고, 나머지는 쉬고 있습니다.\n<next>요약 카드 PR을 머지하고 배포해</next>';
    const cards = await first('list_tasks', {}, '할부');
    if (last.includes('<task-news>')) {
      const asked = /"yours to answer/.test(last) && /"taskId": "([^"]+)"/.exec(last)?.[1];
      if (asked)
        await use('answer_request', { task: asked, answer: '같이 쓴다', because: '목표가 단계를 줄이는 것입니다.' });
      text = /"kind": "done"/.test(last)
        ? '**끝난 것**\n- 맡긴 작업이 끝났습니다. 아래에서 결과를 볼 수 있습니다.'
        : 'NOTHING_NEW';
    } else if (/허용해|진행해/.test(last)) {
      const said = await tools.find((tool) => tool.name === 'list_tasks')?.run({});
      const waits: { id: string; permissions?: { id: string }[] }[] = JSON.parse(said?.text ?? '{}').tasks ?? [];
      for (const { id, permissions } of waits.filter((each) => each.permissions?.length)) {
        await use('pass_approval', { task: id, permissions: permissions?.map((each) => each.id) });
      }
      text = '허용했습니다. 작업이 이어서 합니다.';
    } else if (/모아서|추가해/.test(last)) {
      await act('take_in', await first('find_tasks_outside', { private_too: true }), '영수증도 결제 화면의 일입니다.');
      text = '프로젝트 밖에 있던 영수증 작업을 찾아 넣었습니다.\n<next>영수증 작업도 같은 말투로 고쳐 줘</next>';
    } else if (/정리할 만한/.test(last)) {
      await act('close', cards, '조사가 끝났고 결과는 문서에 있습니다.');
      await act('take_in', await first('find_tasks_outside', { private_too: true }), '영수증도 결제 화면의 일입니다.');
      text = '둘을 정리하면 좋겠습니다.';
    } else if (/이름|제목/.test(last)) {
      await act('title', cards, '말씀하신 이름입니다.', { value: '할부 규칙 표 만들기' });
      text = '제목을 바꿨습니다.';
    } else if (/해\s?줘|고쳐|만들/.test(last)) {
      await use('start_task', { title: '영수증 화면 문구 고치기', context: '결제 화면과 같은 말투로 쓴다.' });
      text = '새 작업을 만들어 시켰습니다. 끝나면 여기에 알려 드릴게요.';
    }
    for (let n = 6; text !== 'NOTHING_NEW' && n < text.length; n += 6) {
      onText?.(text.slice(0, n));
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return { end: 'done' as const, text };
  }
  const cwd = `${DATA_DIR}/chat-cwd`;
  (await import('node:fs')).mkdirSync(cwd, { recursive: true });
  const keyOf = (taskId: string) => {
    const session = registry.getSessionByTaskId(taskId);
    return session?.channelId ? registry.getSessionKey(session.channelId, session.threadTs) : undefined;
  };
  const { loadPermissionPrompt } = await import('../src/permission-prompt-response');
  const answered = async (approvalId: string) => {
    const { sharedStore } = await import('somalib/permission/shared-store');
    await sharedStore.deletePendingApproval(approvalId);
    await dashboard.refreshPendingPermissions();
    dashboard.broadcastSessionUpdate();
  };
  const chats = new ProjectChats(
    createChatHost({
      board: (at) => boardsOnce()(at),
      live: (taskId) => {
        const key = keyOf(taskId);
        const live = key ? dashboard.liveCardOf(key) : undefined;
        return key && live ? { key, ...live } : undefined;
      },
      request: webServer.requestAs,
      outside: tasksOutside,
      takeIn: async (at, taskId, by) => {
        const done = await takeIn(at.id, taskId, by);
        dashboard.broadcastSessionUpdate();
        return done.ok ? { ok: true, body: {} } : done;
      },
      takeOut: (at, taskId, by) => {
        const done = takeOut(at.id, taskId, by);
        dashboard.broadcastSessionUpdate();
        return done.ok ? { ok: true, body: {} } : done;
      },
      callOf,
      answerCall: async (_key, approvalId) => {
        await answered(approvalId);
        return { ok: true };
      },
      prompt: loadPermissionPrompt,
      press: { ...press, allow: async (_key, approvalId) => void (await answered(approvalId)) },
      sentFrom: (id) => getArtifactStore().list(id),
      goesOn: dashboard.cardGoesOn,
      taskAt: (key) => registry.getSessionByKey(key)?.taskId,
      readWorkLog: async (id) => {
        const text = finals.get(id);
        return { entries: text ? [{ kind: 'final', text, seq: 1 } as never] : [], hasMore: false };
      },
      readTurns: async (id) => (await recorder.getConversation(id))?.turns ?? [],
      newTasks: newTasks as never,
      launched: () => {},
      send: async ({ sessionKey, text, order, onAccepted }) => {
        console.log(`TO_TASK ${JSON.stringify({ title: order.title, text })}`);
        await works(sessionKey, text, order.id);
        onAccepted();
      },
      queuedSend: () => false,
      waitingSend: () => false,
      reopen: (at, taskId, by) => reopenProjectTask(at.id, taskId, by),
      leaveFor,
      nameOf: (user) => names[user] ?? user,
      langOf: (user) => parseDisplayLang(userSettingsStore.getUserSettings(user)?.displayLanguage) ?? undefined,
      // With a real model through llmux or not at all (rules/auth.md).
      account: async () => {
        if (model) await assertLlmuxAnswers();
        return { env: { ...buildQueryEnv().env, HOME: cwd, CLAUDE_CODE_TMPDIR: cwd } };
      },
      modelOf: () => ({ model: model ?? 'none', effort: 'medium' }),
      think: (input) => (model ? runHostToolTurn({ ...input, cwd, prices: { calculateTokenCost } }) : scripted(input)),
      heard: projectChatChanged,
      // No Slack here.
      reads: () => true,
      hears: () => false,
      tell: async () => {},
      pageOf: () => undefined,
    }),
    DATA_DIR,
  );
  setProjectChats(chats);
  let due: ReturnType<typeof setTimeout> | undefined;
  dashboard.onBoardChange(() => {
    due ??= setTimeout(() => {
      due = undefined;
      chats.look();
    }, 500);
  });

  // What was said in the tasks: from one short exchange to a long conversation with a table and code in it.
  recorder.setOnTurnRecordedCallback(dashboard.broadcastConversationUpdate);
  const { orderText } = await import('../src/projects/chat/words');
  const stepOf = (step: number) =>
    `${step}단계를 마쳤습니다.\n\n- \`src/checkout/step-${step}.tsx\`에서 주소와 수단을 한 화면으로 옮겼습니다.\n- 테스트 ${step * 3}개를 더했고 모두 통과합니다.\n\n| 화면 | 전 | 후 |\n|---|---|---|\n| 이탈률 | 41% | ${41 - step}% |\n| 단계 | 3 | 1 |\n\n\`\`\`ts\nexport const step = ${step};\n\`\`\`\n\n다음은 ${step + 1}단계입니다.`;
  for (const record of vault.tasks(project.id)) {
    const session = registry.getSessionByTaskId(record.taskId);
    if (!session || session.conversationId) continue;
    session.conversationId = recorder.createConversation(
      session.channelId,
      session.threadTs ?? '',
      OWNER,
      names[OWNER],
      session.title,
    );
    const id = session.conversationId;
    const first = orderText(session.initialInstruction ?? '', '다른 작업과 파일이 겹치지 않습니다.', 'ko');
    // Put there as they are: an answer that is recorded is summarised by a model, and these are only an example.
    const turns = (await recorder.getConversation(id))?.turns ?? [];
    const put = (role: 'user' | 'assistant', rawContent: string) =>
      void turns.push({
        id: randomUUID(),
        role,
        timestamp: Date.now(),
        rawContent,
        ...(role === 'user' ? { userName: names[OWNER], userId: OWNER } : { summarized: true }),
      });
    put('user', first);
    const long = record.title === '카드사별 할부 규칙 조사' ? 30 : 1;
    for (let step = 1; step <= long; step += 1) {
      if (step > 1) put('user', `${step}단계도 이어서 해 줘`);
      put('assistant', stepOf(step));
    }
    recordProjectTask(session, keyOf(record.taskId) as string);
  }
  dashboard.setDashboardChoiceAnswerHandler(async (key, id, label) => {
    console.log(`PRESSED ${JSON.stringify({ title: registry.getSessionByKey(key)?.title, id, text: label })}`);
    await works(key, label);
  });
  dashboard.setDashboardPermissionAnswerHandler(async ({ approvalId, decision }) => {
    console.log(`PRESSED ${JSON.stringify({ approvalId, text: decision })}`);
    const { sharedStore } = await import('somalib/permission/shared-store');
    const pending = await sharedStore.getPendingApproval(approvalId);
    if (!pending) return { ok: false, reason: 'not_found' };
    await sharedStore.deletePendingApproval(approvalId);
    await dashboard.refreshPendingPermissions();
    dashboard.broadcastSessionUpdate();
    return { ok: true, pending, disabledRuleIds: [] };
  });
  dashboard.setDashboardTitleWriter((key, title) => registry.updateSessionTitleByKey(key, title));
  dashboard.setDashboardCloseHandler(async (key) => {
    registry.terminateSession(key);
    dashboard.broadcastSessionUpdate();
    return true as never;
  });
  dashboard.setDashboardModelHandler(async (key, model) => {
    const session = registry.getSessionByKey(key);
    if (session) session.model = model === 'sonnet' ? 'claude-sonnet-4-6' : 'claude-opus-4-6';
    return { status: 'switched' } as never;
  });
  dashboard.setDashboardEffortHandler(async (key, effort) => {
    const session = registry.getSessionByKey(key);
    if (session) session.effort = effort as never;
    dashboard.broadcastSessionUpdate();
    return { status: 'switched', effort } as never;
  });
  dashboard.setDashboardStopHandler(async (key) => {
    clearTimeout(answers.get(key));
    const session = registry.getSessionByKey(key);
    if (session) session.activityState = 'idle';
  });

  // What was said before, unless the folder has it already.
  const chat = chats.chat(project.id);
  if (!chat.read().posts.length && process.env.EMPTY_CHAT !== '1') {
    const taskOf = (title: string) => vault.tasks(project.id).find((record) => record.title === title)?.taskId;
    // A picture a task has made (`RESULT_IMAGE`: a file of this machine).
    const drawn = vault.tasks(project.id).find((record) => record.title === '카드사별 할부 규칙 조사');
    const conversationId = drawn && registry.getSessionByTaskId(drawn.taskId)?.conversationId;
    const picture = process.env.RESULT_IMAGE;
    const kept =
      picture && conversationId
        ? await getArtifactStore().recordSlackUpload({
            conversationId,
            slackFileId: 'F0SHOT',
            filename: 'checkout.png',
            title: '결제 화면 시안',
            snapshot: await getArtifactStore().snapshotBytes(
              conversationId,
              (await import('node:fs')).readFileSync(picture),
            ),
          } as never)
        : undefined;
    const shot = kept && conversationId ? { id: kept.id, conversationId } : undefined;
    const usage = {
      tokens: { input: 1_200, output: 640, cacheWrite: 9_800, cacheRead: 21_000 },
      costUsd: 0.06,
    };
    const talk = (words: string, text: string, tasks: [string, 'new' | 'again' | 'report'][], more = {}) => {
      const said = words ? chat.say({ userId: OWNER, text: words }).post : undefined;
      const turn = chat.startTurn({
        kind: said ? 'person' : 'report',
        userId: OWNER,
        postIds: said ? [said.id] : [],
        eventIds: [],
      });
      chat.endTurn(turn.id, {
        posts: 'answered',
        usage,
        post: {
          id: `a-${turn.id.slice(2)}`,
          text,
          tasks: tasks.map(([title, how]) => ({ taskId: taskOf(title), how })),
          ...more,
        },
      });
    };
    talk(
      '결제 단계를 한 화면으로 줄이고 싶어. 카드사별 할부 규칙도 먼저 알아봐 줘',
      '서로 기다릴 일이 없어서 두 작업으로 나눠 동시에 시작했습니다. 할부 규칙은 조사만 하고, 화면은 바로 합칩니다.',
      [
        ['결제 단계 한 화면으로 합치기', 'new'],
        ['카드사별 할부 규칙 조사', 'new'],
      ],
    );
    talk(
      '',
      '할부 규칙 조사가 끝났습니다.\n\n**끝난 것**\n- 카드사 7곳의 할부 규칙 표. 무이자는 4곳만 5만 원부터입니다.\n\n**하는 중**\n- 결제 단계 합치기',
      [['카드사별 할부 규칙 조사', 'report']],
      {
        ...(shot
          ? {
              results: [
                { taskId: taskOf('카드사별 할부 규칙 조사'), kind: 'image', title: '결제 화면 시안', artifact: shot },
              ],
            }
          : {}),
        suggestions: [
          {
            id: 's-0000000000000001',
            title: '할부 규칙을 결제 화면에 반영하기',
            context: '무이자가 되는 카드사만 5만 원부터 무이자 표시를 보여 준다.',
            rootPostId: 'u-1',
            words: '카드사별 할부 규칙도 먼저 알아봐 줘',
            state: 'open',
          },
        ],
      },
    );
    talk(
      '요약 카드도 만들어 줘. 금액은 서버 값을 그대로 쓰고',
      '금액 계산을 서버로 옮기던 작업이 그 파일을 알고 있지만 이미 병합됐습니다. 요약 카드는 새 작업으로 시작했습니다.',
      [['결제 요약 카드 만들기', 'new']],
    );
    chat.open();
  }
  await chats.boot();

  // The settings the page itself changes, its language among them.
  const { setSettingsRegistry } = await import('../src/conversation/settings-routes');
  const { productionSettingsRegistry } = await import('../src/user-settings-registry-production');
  setSettingsRegistry(productionSettingsRegistry());
  await webServer.startWebServer({ listen: true });
  if (process.env.ASKS === '1') {
    let asked = 0;
    (await import('node:readline')).createInterface({ input: process.stdin }).on('line', (line) => {
      const { title, question, choices, stakes, reversible } = JSON.parse(line);
      const record = vault.tasks(project.id).find((each) => each.title === title);
      const session = record && registry.getSessionByTaskId(record.taskId);
      if (!session) return console.log(`NO_TASK ${title}`);
      asked += 1;
      session.activityState = 'waiting';
      session.actionPanel = {
        channelId: session.channelId,
        userId: OWNER,
        waitingForChoice: true,
        questionTurnId: `turn-${asked}`,
        questionAskedAt: Date.now(),
        pendingQuestion: {
          type: 'user_choice',
          question,
          askId: `ask-live-${asked}`,
          choices: choices.map((label: string, at: number) => ({ id: String(at + 1), label })),
          ...(stakes ? { stakes } : {}),
          ...(reversible === undefined ? {} : { reversible }),
        } as never,
      };
      dashboard.broadcastSessionUpdate();
    });
  }
  const signIn = (user: string) =>
    `${base}/auth/sso?token=${encodeURIComponent(issueSlackToken({ slackUserId: user, email: `${user}@example.com`, name: names[user] }))}`;
  const base = `http://127.0.0.1:${process.env.CONVERSATION_VIEWER_PORT}`;
  console.log(
    `READY ${JSON.stringify({
      signIn: signIn(OWNER),
      signInOther: signIn(OTHER),
      list: `${base}/dashboard/projects`,
      project: `${base}/dashboard/projects/${project.id}`,
      empty: `${base}/dashboard/projects/${empty.id}`,
      archived: `${base}/dashboard/projects/${shelved.id}`,
    })}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
