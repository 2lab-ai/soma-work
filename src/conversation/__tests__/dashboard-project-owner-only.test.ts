/**
 * Who may give a project's task work from the dashboard: the person who made the project, signed in as themselves.
 * Everybody else, an admin in admin mode and a viewer token too, is told so with one code on every write route. What
 * ends work stays open to an admin, and a task in no project is as it was.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConfig = {
  conversation: { summaryModel: 'm', viewerHost: '127.0.0.1', viewerPort: 0, viewerUrl: '', viewerToken: 'test-token' },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: 'test-jwt-secret',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config')>()),
  config: mockConfig,
}));
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
const loadArchive = vi.hoisted(() => vi.fn());
vi.mock('../../session-archive', () => ({ getArchiveStore: () => ({ listRecent: () => [], load: loadArchive }) }));
const loadPrompt = vi.hoisted(() => vi.fn());
vi.mock('../../permission-prompt-response', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../permission-prompt-response')>()),
  loadPermissionPrompt: loadPrompt,
}));

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';
const KEY = 'C0WORK-100.000';
const PLAIN = 'C0WORK-200.000';
/** A session as the registry keys it, and the older form of the same key, which its lookups take too. */
const WORK = 'work:C0WORK:400.000';
const WORK_OLDER = 'C0WORK-400.000';
const ARCHIVED = { sessionKey: 'C0WORK-300.000', archivedAt: 1793600000000 };
const REFUSAL = { error: '프로젝트 작업은 만든 사람만 지시할 수 있습니다', code: 'project_owner_only' };

/** Every route that gives a session work or answers it: the path after its key, a good body, what must not run. */
const GIVES_WORK: Array<[route: string, body: object, handler: string]> = [
  ['command', { message: 'Write the release notes' }, 'command'],
  ['command', { message: 'Write the release notes', requestId: 'req-00000001' }, 'command'],
  ['queue/item-1/promote', { epoch: 0, turnEpoch: 0 }, 'queue'],
  ['queue/item-1/cancel', { epoch: 0, turnEpoch: 0 }, 'queue'],
  ['queue/item-1/edit', { epoch: 0, turnEpoch: 0, text: 'Other words' }, 'queue'],
  ['goal', { action: 'add', objective: 'Ship it' }, 'goal'],
  ['goal', { action: 'resume', goalId: 'g1' }, 'goal'],
  ['goal', { action: 'move', goalId: 'g1', to: 0 }, 'goal'],
  ['goal', { action: 'edit', goalId: 'g1', objective: 'Ship it' }, 'goal'],
  ['goal-decision', { goalId: 'g1', decisionId: 'd1', decision: 'continue' }, 'goalDecision'],
  ['instruction-approval', { requestId: 'iap_1', decision: 'approve' }, 'approval'],
  ['plan', { decision: 'start', revision: 1 }, 'plan'],
  ['user-action', { id: 'a1', status: 'done' }, 'userAction'],
  ['rollback', { anchor: 'x', label: 'Back', source: 'input' }, 'rollback'],
  ['rollback', { redo: true }, 'rollback'],
  ['model', { model: 'opus' }, 'model'],
  ['effort', { effort: 'high' }, 'effort'],
  ['answer-choice', { choiceId: '1', label: 'Yes', question: 'Go?' }, 'choice'],
  ['answer-multi-choice', { selections: { q1: { choiceId: '1', label: 'Yes' } } }, 'multiChoice'],
  ['submit-recommended', {}, 'recommended'],
  ['permission', { approvalId: 'approval_1', decision: 'approve' }, 'permission'],
  ['star', { starred: true }, 'star'],
  ['revive', {}, 'revive'],
];

/** What ends work, or stops it: an admin may still do it. */
const ENDS_WORK: Array<[route: string, body: object, handler: string]> = [
  ['stop', {}, 'stop'],
  ['close', {}, 'close'],
  ['trash', {}, 'trash'],
  ['goal', { action: 'pause', goalId: 'g1' }, 'goal'],
  ['goal', { action: 'delete', goalId: 'g1', expect: 'current' }, 'goal'],
];

describe('a project’s task on the dashboard — only the person who made it gives it work', () => {
  let web: typeof import('../web-server');
  let test: import('../../test-utils/project-vault').TestVault;
  let project: import('../../projects/vault').Project;
  const ran: Record<string, ReturnType<typeof vi.fn>> = {};
  const env = { ...process.env };

  beforeAll(async () => {
    await import('../web-server');
    await import('../dashboard');
  }, 300_000);

  beforeEach(async () => {
    vi.resetModules();
    currentKey = KEY;
    process.env.ADMIN_USERS = ADMIN;
    (await import('../../admin-utils')).resetAdminUsersCache();
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    test.join(project, 'task_1');
    test.join(project, 'task_3');
    test.join(project, 'task_4');
    web = await import('../web-server');
    await (await import('../__fixtures__/public-channel')).registerPublicChannel('C0WORK');
    await wire(await import('../dashboard'));
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    await web.stopWebServer();
    test.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  async function wire(dashboard: typeof import('../dashboard')) {
    const session = (threadTs: string, taskId: string) => ({
      sessionId: `sid-${threadTs}`,
      taskId,
      ownerId: OWNER,
      channelId: 'C0WORK',
      threadTs,
      state: 'MAIN',
      activityState: 'waiting',
      lastActivity: new Date(),
    });
    const sessions = new Map<string, any>([
      [KEY, session('100.000', 'task_1')],
      [PLAIN, session('200.000', 'task_2')],
      [WORK, session('400.000', 'task_4')],
    ]);
    dashboard.setDashboardSessionAccessor(() => sessions);
    loadArchive.mockReset().mockReturnValue({
      ...ARCHIVED,
      taskId: 'task_3',
      ownerId: OWNER,
      channelId: 'C0WORK',
      sessionId: 'sid-3',
      archiveReason: 'sleep_expired',
    });
    loadPrompt.mockReset().mockImplementation(async () => prompt());

    const done = (name: string, answer: unknown) => {
      ran[name] = vi.fn(async () => answer);
      return ran[name] as never;
    };
    const now = (name: string, answer: unknown) => {
      ran[name] = vi.fn(() => answer);
      return ran[name] as never;
    };
    dashboard.setDashboardCommandHandler(done('command', undefined));
    dashboard.setDashboardFollowupHandler({ act: done('queue', { ok: true }), view: () => undefined } as never);
    dashboard.setDashboardGoalHandler(done('goal', {}));
    dashboard.setDashboardGoalDecisionHandler(now('goalDecision', { ok: true, decision: 'continue' }));
    dashboard.setDashboardInstructionApprovals({
      get: () => ({ sessionKey: currentKey }),
      answer: now('approval', { ok: true, decision: 'approve' }),
      allows: () => true,
      listFor: () => [],
    } as never);
    dashboard.setDashboardTaskPlanHandler(done('plan', { status: 200, body: { ok: true } }));
    dashboard.setDashboardUserActionHandler(done('userAction', { status: 200, body: { ok: true } }));
    dashboard.setDashboardRollbackHandler({
      points: done('points', { points: [] }),
      request: done('rollback', { ok: true }),
    } as never);
    dashboard.setDashboardModelHandler(done('model', {}));
    dashboard.setDashboardEffortHandler(done('effort', {}));
    dashboard.setDashboardChoiceAnswerHandler(done('choice', undefined));
    dashboard.setDashboardMultiChoiceAnswerHandler(done('multiChoice', undefined));
    dashboard.setDashboardSubmitRecommendedHandler(done('recommended', undefined));
    dashboard.setDashboardPermissionAnswerHandler(done('permission', { ok: true }));
    const alive = { ok: true, sessionKey: KEY, starred: true, revived: true };
    dashboard.setDashboardLifecycleHandler({
      star: now('star', alive),
      revive: now('revive', alive),
      restore: done('restore', alive),
    } as never);
    dashboard.setDashboardStopHandler(done('stop', undefined));
    dashboard.setDashboardCloseHandler(done('close', undefined));
    dashboard.setDashboardTrashHandler(done('trash', undefined));
  }

  let currentKey = KEY;
  const prompt = () => ({
    user: OWNER,
    channel: 'C0WORK',
    thread_ts: currentKey === KEY ? '100.000' : '200.000',
    tool_name: 'Bash',
    input: { command: 'ls' },
    created_at: 1,
    expires_at: 2,
  });
  const inject = (request: object) => web.injectWebServer(request as never);

  async function signIn(slackUserId: string): Promise<Record<string, string>> {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string };
  }

  async function post(headers: Record<string, string>, key: string, route: string, payload: object) {
    currentKey = key;
    const answer = await inject({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(key)}/${route}`,
      headers,
      payload,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) };
  }

  const adminMode = async () => ({ ...(await signIn(ADMIN)), 'x-admin-mode': 'on' });
  const viewer = { authorization: 'Bearer test-token' };

  it.each(GIVES_WORK)('%s %j: the owner only', async (route, body, handler) => {
    for (const [who, headers] of [
      ['an admin in admin mode', await adminMode()],
      ['a viewer token', viewer],
    ] as const) {
      expect(await post(headers, KEY, route, body), who).toEqual({ status: 403, body: REFUSAL });
    }
    for (const user of [OTHER, ADMIN]) expect((await post(await signIn(user), KEY, route, body)).status).toBe(403);
    expect(ran[handler]).not.toHaveBeenCalled();

    expect((await post(await signIn(OWNER), KEY, route, body)).status).toBe(200);
    expect(ran[handler]).toHaveBeenCalledTimes(1);
  });

  // The permission route takes no older key at all: 404.
  it.each(
    GIVES_WORK.filter(([route]) => route !== 'permission'),
  )('%s %j: no way round it by the older form of the task’s key', async (route, body, handler) => {
    for (const headers of [await adminMode(), viewer, await signIn(OTHER)]) {
      expect((await post(headers, WORK_OLDER, route, body)).status).toBe(403);
    }
    expect(ran[handler]).not.toHaveBeenCalled();
  });

  it.each([
    ['command', { message: 'Write the release notes' }],
    ['queue/item-1/cancel', { epoch: 0, turnEpoch: 0 }],
    ['plan', { decision: 'start', revision: 1 }],
    ['user-action', { id: 'a1', status: 'done' }],
    ['answer-choice', { choiceId: '1', label: 'Yes', question: 'Go?' }],
    ['answer-multi-choice', { selections: { q1: { choiceId: '1', label: 'Yes' } } }],
    ['submit-recommended', {}],
  ])('%s: someone else, who may instruct a task of a public channel, may not here', async (route, body) => {
    for (const user of [OTHER, ADMIN]) {
      const headers = await signIn(user);
      expect(await post(headers, KEY, route, body), user).toEqual({ status: 403, body: REFUSAL });
      expect((await post(headers, PLAIN, route, body)).status, `${user}, a task in no project`).toBe(200);
    }
  });

  it.each(
    GIVES_WORK,
  )('%s %j: a task in no project is an admin’s to answer, as before', async (route, body, handler) => {
    expect((await post(await adminMode(), PLAIN, route, body)).status).toBe(200);
    expect(ran[handler]).toHaveBeenCalledTimes(1);
  });

  it.each(ENDS_WORK)('%s %j: an admin may still end the work', async (route, body, handler) => {
    expect((await post(await signIn(OTHER), KEY, route, body)).status).toBe(403);
    expect(ran[handler]).not.toHaveBeenCalled();
    expect((await post(await adminMode(), KEY, route, body)).status).toBe(200);
    expect(ran[handler]).toHaveBeenCalledTimes(1);
  });

  it('goal-decision: an admin may end the goal, not go on with it', async () => {
    const answer = { goalId: 'g1', decisionId: 'd1', decision: 'cancel' };
    expect((await post(await adminMode(), KEY, 'goal-decision', answer)).status).toBe(200);
  });

  it.each([
    ['star', { starred: true }],
    ['revive', {}],
  ])('%s: an archived task of a project comes back for its owner only', async (route, body) => {
    const key = `archived_${ARCHIVED.sessionKey}_${ARCHIVED.archivedAt}`;
    expect(await post(await adminMode(), key, route, body)).toEqual({ status: 403, body: REFUSAL });
    expect(await post(viewer, key, route, body)).toEqual({ status: 403, body: REFUSAL });
    expect(ran.restore).not.toHaveBeenCalled();
    expect((await post(await signIn(OWNER), key, route, body)).status).toBe(200);
    expect(ran.restore).toHaveBeenCalledTimes(1);
  });

  it('what a permission prompt of a project’s task asks is the owner’s to read', async () => {
    const read = async (headers: Record<string, string>) =>
      inject({
        method: 'GET',
        url: `/api/dashboard/session/${encodeURIComponent(KEY)}/permission/approval_1`,
        headers,
      });
    expect((await read(await adminMode())).statusCode).toBe(403);
    expect((await read(await signIn(OWNER))).statusCode).toBe(200);
  });

  it('the points a rollback may go to are the owner’s to read', async () => {
    const read = async (headers: Record<string, string>) =>
      inject({ method: 'GET', url: `/api/dashboard/session/${encodeURIComponent(KEY)}/rollback-points`, headers });
    expect(JSON.parse((await read(await adminMode())).body)).toEqual(REFUSAL);
    expect((await read(await signIn(OWNER))).statusCode).toBe(200);
  });

  it('a task of a project that was deleted, or whose file cannot be read, is no more anybody’s', async () => {
    test.vault.delete(project.id);
    expect(await post(await adminMode(), KEY, 'command', { message: 'Go on' })).toEqual({ status: 403, body: REFUSAL });
    expect(await post(viewer, KEY, 'command', { message: 'Go on' })).toEqual({ status: 403, body: REFUSAL });
    test.breakVault();
    expect(await post(await adminMode(), KEY, 'command', { message: 'Go on' })).toEqual({ status: 403, body: REFUSAL });
    expect(ran.command).not.toHaveBeenCalled();
  });

  describe('an instruction that would not run is refused on the page, not called sent', () => {
    const command = (headers: Record<string, string>, message: string, key = KEY, requestId?: string) =>
      post(headers, key, 'command', { message, ...(requestId ? { requestId } : {}) });
    const routerLike = (text: string) => (text === 'sandbox on' ? ('control' as const) : ('instruction' as const));

    beforeEach(async () => (await import('../dashboard')).setDashboardCommandClassifier(routerLike));

    it('its project was archived: the thread’s own words, and nothing is sent', async () => {
      const owner = await signIn(OWNER);
      test.vault.setArchived(project.id, true);
      const { projectRefusal } = await import('../../projects/turn');
      expect(await command(owner, 'Go on')).toEqual({ status: 409, body: { error: projectRefusal('archived').text } });
      expect(ran.command).not.toHaveBeenCalled();
      // A task in no project is as it was.
      expect((await command(owner, 'Go on', PLAIN)).status).toBe(200);
    });

    it('no sandbox is sure to hold it: the command that turns it on, and a stop, still go to the thread', async () => {
      const owner = await signIn(OWNER);
      process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
      expect((await command(owner, 'Go on')).status).toBe(409);
      expect(ran.command).not.toHaveBeenCalled();
      expect(await command(owner, 'sandbox on')).toEqual({ status: 200, body: { ok: true, answer: 'thread' } });
      expect(await command(owner, '!')).toEqual({ status: 200, body: { ok: true } });
      expect(ran.command.mock.calls.map(([, message]) => message)).toEqual(['sandbox on', '!']);
    });

    it('sent again with its id after the project was archived, one that went in is not told it was refused', async () => {
      const owner = await signIn(OWNER);
      const first = await command(owner, 'Go on', KEY, 'req-00000001');
      expect(first.status).toBe(200);
      test.vault.setArchived(project.id, true);
      expect(await command(owner, 'Go on', KEY, 'req-00000001')).toEqual(first);
      // One that was refused may be tried again with its id.
      expect((await command(owner, 'Go on', KEY, 'req-00000002')).status).toBe(409);
      test.vault.setArchived(project.id, false);
      expect((await command(owner, 'Go on', KEY, 'req-00000002')).status).toBe(200);
      expect(ran.command).toHaveBeenCalledTimes(2);
    });

    it('a task that is gone: 404, also to an admin and a viewer token', async () => {
      for (const headers of [await signIn(ADMIN), await adminMode(), viewer]) {
        expect(await command(headers, 'Go on', 'C0WORK-900.000')).toEqual({
          status: 404,
          body: { error: '작업을 찾을 수 없습니다' },
        });
      }
      expect(ran.command).not.toHaveBeenCalled();
    });
  });
});
