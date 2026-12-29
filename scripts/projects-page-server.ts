/**
 * The project pages on a real dashboard server, for looking at them in a browser and for screenshots: the real web
 * server, routes, session registry and project vault (scratch data directory), with a person whose project has a task
 * in every group, one the bot was killed in and a closed one to open again, cron jobs and what it used, and someone else
 * who asks to add to it (`signInOther`). Sending a command or starting a task is a stub that answers and moves the board.
 *
 * Run from the repo root (it prints `READY {…}` with a sign-in URL and the ids once it listens):
 *   SOMA_CONFIG_DIR=$TMP/cfg DATA_DIR=$TMP/data CONVERSATION_VIEWER_PORT=33991 CONVERSATION_VIEWER_TOKEN=tok \
 *   DASHBOARD_JWT_SECRET=secret npx tsx scripts/projects-page-server.ts
 */

const OWNER = 'U0PROJECTS';
const OTHER = 'U0SOMEONE';

async function main() {
  // The English catalogs, as src/index.ts loads them: an en cookie sees the page in English.
  await import('@soma/common/i18n-en');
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
  const { setTaskReviver } = await import('../src/projects/reopen');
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

  for (const user of [OWNER, OTHER]) userSettingsStore.setUserProjects(user, true);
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
    { owner, projectId, channel } = { owner: OWNER, projectId: project.id, channel: 'C0GENERAL' },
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
  dashboard.setDashboardCommandHandler(async (key, message) => {
    console.log(`COMMAND ${JSON.stringify({ key, message })}`);
    const session = registry.getSessionByKey(key);
    if (!session) return;
    session.activityState = 'working';
    session.lastActivity = new Date();
    dashboard.broadcastSingleSessionUpdate(key);
  });
  dashboard.setDashboardNewTaskProvider({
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
    start: async (_userId: string, submission: { prompt: string; channelId: string; projectId?: string }) => {
      console.log(`NEW_TASK ${JSON.stringify(submission)}`);
      const made = task(
        submission.prompt.slice(0, 60),
        (s) => {
          s.activityState = 'working';
        },
        0,
      );
      dashboard.broadcastSessionUpdate();
      return {
        status: 'running',
        channel: submission.channelId,
        threadTs: made.session.threadTs,
        sessionKey: made.key,
        permalink: buildThreadPermalink('C0GENERAL', made.session.threadTs as string) ?? undefined,
      };
    },
  } as never);

  await webServer.startWebServer({ listen: true });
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
