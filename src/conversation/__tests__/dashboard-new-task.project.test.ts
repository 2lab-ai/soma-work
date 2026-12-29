/**
 * A new task in a project (`projectId`): only its owner's, active, with projects on. A refusal comes before anything is
 * in Slack, and one for a project that is not the person's says no more than one for a project that never was.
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
vi.mock('../../session-archive', () => ({ getArchiveStore: () => ({ listRecent: () => [] }) }));

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';

const CONTEXT = {
  models: [
    {
      nickname: 'opus[1m]',
      model: 'claude-opus-5-5[1m]',
      label: 'Opus 5.5 (1M)',
      battery: { level: 0.5, best: 0.5, windows: [], accounts: { measured: 1, total: 1, available: 1 } },
    },
  ],
  defaultModel: 'opus[1m]',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  defaultEffort: 'xhigh',
  channels: [{ id: 'C0WORK', name: 'work', repos: ['acme/widgets'] }],
  defaultChannelId: 'C0WORK',
  membershipUnknown: false,
  autogoalDefault: true,
  usage: { scope: 'shared-pool', source: 'llmux', fetchedAt: 1 },
  limits: { maxPromptChars: 12000, maxFiles: 10, maxFileBytes: 20971520, maxTotalBytes: 31457280 },
};
const LAUNCH = {
  channel: 'C0WORK',
  threadTs: '1792735000.000100',
  sessionKey: 'C0WORK:1792735000.000100',
  permalink: 'https://slack.example/p1',
  status: 'running',
};

describe('POST /api/dashboard/new-task — projectId', () => {
  let web: typeof import('../web-server');
  let settings: typeof import('../../user-settings-store')['userSettingsStore'];
  let test: import('../../test-utils/project-vault').TestVault;
  const provider = { context: vi.fn(), start: vi.fn(), ensureChannel: vi.fn() };
  const env = { ...process.env };
  let seq = 0;

  beforeAll(async () => {
    await import('../web-server');
    await import('../dashboard');
  }, 300_000);

  beforeEach(async () => {
    vi.resetModules();
    process.env.ADMIN_USERS = ADMIN;
    (await import('../../admin-utils')).resetAdminUsersCache();
    settings = (await import('../../user-settings-store')).userSettingsStore;
    test = (await import('../../test-utils/project-vault')).openTestVault();
    web = await import('../web-server');
    const dashboard = await import('../dashboard');
    provider.context.mockReset().mockImplementation(async () => structuredClone(CONTEXT));
    provider.start.mockReset().mockResolvedValue(LAUNCH);
    provider.ensureChannel.mockReset();
    dashboard.setDashboardNewTaskProvider(provider as never);
    dashboard.setDashboardEpicTasks(() => true);
    dashboard.setDashboardCommandClassifier((text) => (text.startsWith('/') ? 'control' : 'instruction'));
    for (const user of [OWNER, OTHER, ADMIN]) settings.setUserProjects(user, true);
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    await web.stopWebServer();
    test.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  const inject = (request: object) => web.injectWebServer(request as never);

  async function signIn(slackUserId: string) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string, 'content-type': 'application/json' };
  }

  async function start(user: string, change: Record<string, unknown>, headers: Record<string, string> = {}) {
    seq += 1;
    const answer = await inject({
      method: 'POST',
      url: '/api/dashboard/new-task',
      headers: { ...(await signIn(user)), ...headers },
      payload: {
        requestId: `req-project-${seq}`,
        prompt: 'Write the release notes',
        model: 'opus[1m]',
        effort: 'xhigh',
        channelId: 'C0WORK',
        autogoal: true,
        autoz: false,
        attachments: [],
        ...change,
      },
    });
    return { status: answer.statusCode, raw: answer.body, body: JSON.parse(answer.body) };
  }

  const nothingInSlack = () => {
    expect(provider.start).not.toHaveBeenCalled();
    expect(provider.ensureChannel).not.toHaveBeenCalled();
  };

  it('starts in the person’s own project: the launch carries it', async () => {
    const project = test.project(OWNER);
    const answer = await start(OWNER, { projectId: project.id });
    expect(answer.body).toEqual({ ok: true, ...LAUNCH });
    expect(provider.start.mock.calls[0][0]).toBe(OWNER);
    expect(provider.start.mock.calls[0][1]).toMatchObject({ projectId: project.id, prompt: 'Write the release notes' });
  });

  it('for an admin who has the sandbox off for their tasks too', async () => {
    process.env.SOMA_SANDBOX_OFF_ALLOWED = 'true';
    settings.setUserSandboxDisabled(ADMIN, true);
    const project = test.project(ADMIN);
    expect((await start(ADMIN, { projectId: project.id })).status).toBe(200);
    expect(provider.start.mock.calls[0][1]).toMatchObject({ projectId: project.id });
  });

  it('without one, the launch has no project, as before', async () => {
    await start(OWNER, {});
    expect(provider.start.mock.calls[0][1]).not.toHaveProperty('projectId');
  });

  it('unknown, kept by its owner to themselves, of an owner with projects off, deleted: one and the same 404', async () => {
    const project = test.project(OWNER);
    const unknown = await start(OWNER, { projectId: 'p-0123456789abcdef' });
    expect(unknown).toMatchObject({ status: 404, body: { error: '프로젝트를 찾을 수 없습니다' } });
    test.vault.setShare(project.id, 'owner');
    const answers = [
      await start(OTHER, { projectId: project.id }),
      await start(OTHER, { projectId: project.id, epic: false, prompt: '/help' }),
    ];
    test.vault.setShare(project.id, 'work');
    settings.setUserProjects(OWNER, false);
    for (const user of [OWNER, OTHER, ADMIN]) answers.push(await start(user, { projectId: project.id }));
    settings.setUserProjects(OWNER, true);
    test.vault.delete(project.id);
    answers.push(await start(OWNER, { projectId: project.id }));
    for (const answer of answers) expect(answer).toMatchObject({ status: 404, raw: unknown.raw });
    nothingInSlack();
  });

  it('someone else’s: its owner is asked first; one who was let in starts it as their own', async () => {
    const project = test.project(OWNER);
    const unasked = () => provider.start.mock.calls.slice(-1)[0][1].unasked;
    // An admin outside 관리자 모드 is asked for like anyone.
    for (const user of [OTHER, ADMIN]) {
      expect((await start(user, { projectId: project.id })).status).toBe(200);
      expect(unasked()).toBe('ask');
    }
    expect((await start(ADMIN, { projectId: project.id }, { 'x-admin-mode': 'on' })).status).toBe(200);
    expect(unasked()).toBe('admin');
    // What the page says of it is not taken.
    test.vault.allow(project.id, { userId: OTHER, by: OWNER });
    expect((await start(OTHER, { projectId: project.id, unasked: 'admin' })).status).toBe(200);
    expect(unasked()).toBeUndefined();
    expect((await start(OWNER, { projectId: project.id })).status).toBe(200);
    expect(unasked()).toBeUndefined();
  });

  it.each([
    [null],
    [7],
    [['p-0123456789abcdef']],
    [{ id: 'p-0123456789abcdef' }],
    [''],
    ['../x'],
    ['__proto__'],
  ])('%j is no project: the same 404', async (projectId) => {
    expect(await start(OWNER, { projectId })).toMatchObject({
      status: 404,
      body: { error: '프로젝트를 찾을 수 없습니다' },
    });
    nothingInSlack();
  });

  it('an archived one: 409, and what to do', async () => {
    const project = test.project(OWNER);
    test.vault.setArchived(project.id, true);
    const answer = await start(OWNER, { projectId: project.id });
    expect(answer).toMatchObject({ status: 409, body: { error: expect.stringContaining('되살려') } });
    nothingInSlack();
  });

  it('an epic: 409', async () => {
    const answer = await start(OWNER, { projectId: test.project(OWNER).id, epic: true });
    expect(answer).toMatchObject({ status: 409, body: { error: expect.stringContaining('에픽') } });
    nothingInSlack();
  });

  it('where the sandbox is not sure to be on: 409, and what to do', async () => {
    const project = test.project(ADMIN);
    process.env.SOMA_SANDBOX_ALLOW_UNAVAILABLE = 'true';
    const unsure = await start(ADMIN, { projectId: project.id });
    expect(unsure).toMatchObject({ status: 409, body: { error: expect.stringContaining('관리자') } });
    nothingInSlack();
  });

  it.each(['/help', '  /model opus'])('`%s` is a command, no task: 400', async (prompt) => {
    const answer = await start(OWNER, { projectId: test.project(OWNER).id, prompt });
    expect(answer).toMatchObject({ status: 400, body: { error: expect.stringContaining('할 일') } });
    nothingInSlack();
  });

  it('a refused launch may be sent again with the same id once it can start', async () => {
    const project = test.project(OWNER);
    test.vault.setArchived(project.id, true);
    expect((await start(OWNER, { projectId: project.id, requestId: 'req-again-1' })).status).toBe(409);
    test.vault.setArchived(project.id, false);
    expect((await start(OWNER, { projectId: project.id, requestId: 'req-again-1' })).status).toBe(200);
    expect(provider.start).toHaveBeenCalledTimes(1);
  });
});
