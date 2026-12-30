/**
 * Who may give a project's task work from the dashboard: people signed in as themselves, never a viewer token. The
 * person who made the project and those they let in instruct it; anyone else's words wait for that person, and an admin
 * in admin mode goes at once, onto the task's list. A task in no project is as it was.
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
const REFUSAL = { error: '프로젝트 작업에는 Slack 계정으로 로그인해야 지시할 수 있습니다', code: 'sign_in' };
/** An instruction or an answer: anyone signed in may send one, as themselves. */
const INSTRUCTS = /^(command|queue|plan|user-action|answer|submit)/;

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

describe('a project’s task on the dashboard — who gives it work', () => {
  let mayInstruct: typeof import('../../projects/turn').mayInstructProjectTask;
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
    asked = { type: 'user_choice' };
    process.env.ADMIN_USERS = ADMIN;
    (await import('../../admin-utils')).resetAdminUsersCache();
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    test.join(project, 'task_1');
    test.join(project, 'task_3');
    test.join(project, 'task_4');
    mayInstruct = (await import('../../projects/turn')).mayInstructProjectTask;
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
      get actionPanel() {
        return asked && { pendingQuestion: asked };
      },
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
      allows: ({ session, senderId }: any) => mayInstruct(session.taskId, senderId) ?? true,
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
  /** What every task asks. */
  let asked: object | undefined; // without a name, unless a test names it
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

  it.each(
    GIVES_WORK,
  )('%s %j: not over a viewer token; the owner’s, and an admin’s in admin mode', async (route, body, handler) => {
    // Whether they may take these two is the decision's own to say, which this file fakes.
    const decides = ['goal-decision', 'instruction-approval'].includes(route);
    if (!decides) expect((await post(viewer, KEY, route, body)).status).toBe(403);
    if (INSTRUCTS.test(route)) expect((await post(viewer, KEY, route, body)).body).toEqual(REFUSAL);
    // The permission route takes no older key at all: 404.
    if (INSTRUCTS.test(route)) expect((await post(viewer, WORK_OLDER, route, body)).status).toBe(403);
    if (!decides && !INSTRUCTS.test(route)) {
      for (const user of [OTHER, ADMIN]) expect((await post(await signIn(user), KEY, route, body)).status).toBe(403);
    }
    expect(ran[handler]).not.toHaveBeenCalled();

    expect((await post(await signIn(OWNER), KEY, route, body)).status).toBe(200);
    expect(test.vault.tasks(project.id).find((task) => task.taskId === 'task_1')?.allowed).toBeUndefined();
    expect((await post(await adminMode(), KEY, route, body)).status).toBe(200);
    expect(ran[handler]).toHaveBeenCalledTimes(2);
    // Whoever's words run there is on its list, for its owner to see and to take off.
    const listed = test.vault.tasks(project.id).find((task) => task.taskId === 'task_1')?.allowed;
    expect(listed?.map((guest) => [guest.userId, guest.by])).toEqual(
      INSTRUCTS.test(route) ? [[ADMIN, ADMIN]] : undefined,
    );
  });

  it.each([
    'answer-choice',
    'answer-multi-choice',
    'submit-recommended',
  ])('%s: an answer to a question that is over lets no admin into the task', async (route) => {
    const [, body, handler] = GIVES_WORK.find(([each]) => each === route) ?? ['', {}, ''];
    asked = { type: 'user_choice', askRef: 'ask-2' };
    const listed = () => test.vault.tasks(project.id).find((task) => task.taskId === 'task_1')?.allowed;
    expect((await post(await adminMode(), KEY, `${route}?ask=ask-1`, body)).status).toBe(409);
    expect(listed()).toBeUndefined();
    expect(ran[handler]).not.toHaveBeenCalled();
    // Who may not answer at all hears that, and nothing of what is asked.
    expect((await post(viewer, KEY, `${route}?ask=ask-1`, body)).body).toEqual(REFUSAL);
    expect((await post(await adminMode(), KEY, `${route}?ask=ask-2`, body)).status).toBe(200);
    expect(listed()?.map(({ userId }) => userId)).toEqual([ADMIN]);
  });

  it('nor does one when nothing is asked any more, from a page that names no question', async () => {
    asked = undefined;
    for (const [route, body, handler] of GIVES_WORK.filter(([each]) => /^(answer|submit)/.test(each))) {
      expect((await post(await adminMode(), KEY, route, body)).status).toBe(409);
      expect(ran[handler]).not.toHaveBeenCalled();
    }
    expect(test.vault.tasks(project.id).find((task) => task.taskId === 'task_1')?.allowed).toBeUndefined();
  });

  it('someone else’s instruction is sent as theirs, and waits for the project’s owner; once let in, it runs', async () => {
    const said = async (user: string, key = KEY) =>
      (await post(await signIn(user), key, 'command', { message: 'Go on' })).body;
    expect(await said(OTHER)).toEqual({ ok: true, pendingApproval: true });
    expect(await said(ADMIN)).toEqual({ ok: true, pendingApproval: true });
    expect(ran.command.mock.calls.map((call) => call[3])).toEqual([OTHER, ADMIN]);
    expect(await said(OTHER, PLAIN)).toEqual({ ok: true });
    test.vault.allow(project.id, { userId: OTHER, by: OWNER }, 'task_1');
    expect(await said(OTHER)).toEqual({ ok: true });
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
  ])('%s: an archived task of a project comes back for its owner and an admin', async (route, body) => {
    const key = `archived_${ARCHIVED.sessionKey}_${ARCHIVED.archivedAt}`;
    expect(await post(viewer, key, route, body)).toEqual({ status: 403, body: REFUSAL });
    expect((await post(await signIn(OTHER), key, route, body)).status).toBe(403);
    expect(ran.restore).not.toHaveBeenCalled();
    expect((await post(await signIn(OWNER), key, route, body)).status).toBe(200);
    expect((await post(await adminMode(), key, route, body)).status).toBe(200);
    expect(ran.restore).toHaveBeenCalledTimes(2);
  });

  it('what a permission prompt asks, and the points of a rollback: its owner’s and an admin’s to read', async () => {
    for (const what of ['permission/approval_1', 'rollback-points']) {
      const read = async (headers: Record<string, string>) =>
        (await inject({ method: 'GET', url: `/api/dashboard/session/${encodeURIComponent(KEY)}/${what}`, headers }))
          .statusCode;
      expect(await read(await signIn(OTHER)), what).toBe(403);
      for (const headers of [await adminMode(), await signIn(OWNER)]) expect(await read(headers), what).toBe(200);
    }
  });

  it('a task of a project that was deleted, or whose file cannot be read, takes nobody’s words', async () => {
    const { projectRefusal } = await import('../../projects/turn');
    const said = async (headers: Record<string, string>) => post(headers, KEY, 'command', { message: 'Go on' });
    test.vault.delete(project.id);
    const gone = { status: 409, body: { error: projectRefusal('deleted').text } };
    for (const headers of [await adminMode(), await signIn(OWNER)]) expect(await said(headers)).toEqual(gone);
    expect(await said(viewer)).toEqual({ status: 403, body: REFUSAL });
    test.breakVault();
    expect(await said(await adminMode())).toEqual({ status: 409, body: { error: projectRefusal('unreadable').text } });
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
