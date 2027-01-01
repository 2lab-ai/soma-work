/**
 * The cron jobs of a project over the dashboard's own server and sign-in: who may add, change, run, let in and delete
 * one, what each reads of it, and what its people are told. Real vault and job storage; the scheduler is a stub.
 */
import * as path from 'node:path';
import { type CronExecutionRecord, CronStorage } from 'somalib/cron/cron-storage';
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
const GUEST = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';
const NEW = { prompt: 'Look at yesterday’s pull requests\nand the docs', expression: '0 0 * * *', channel: 'C0WORK' };

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

describe('a project’s cron jobs', () => {
  let web: typeof import('../web-server');
  let test: import('../../test-utils/project-vault').TestVault;
  let project: import('../../projects/vault').Project;
  let storage: CronStorage;
  let notify: ReturnType<typeof vi.fn<(user: string, text: string) => Promise<void>>>;
  let runJob: ReturnType<typeof vi.fn<(id: string, by: string) => Promise<{ ok: boolean; message: string }>>>;
  let history: CronExecutionRecord[];
  let base = '';
  const env = { ...process.env };

  beforeAll(async () => {
    await import('../web-server');
    await import('../dashboard');
  }, 300_000);

  beforeEach(async () => {
    vi.resetModules();
    process.env.ADMIN_USERS = ADMIN;
    (await import('../../admin-utils')).resetAdminUsersCache();
    const settings = (await import('../../user-settings-store')).userSettingsStore;
    settings.setUserProjects(OWNER, true);
    vi.spyOn(settings, 'isUserAccepted').mockReturnValue(true);
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    base = `/api/projects/${project.id}`;
    await (await import('../__fixtures__/public-channel')).registerPublicChannel('C0WORK');
    storage = new CronStorage(path.join(test.dir, 'cron-jobs.json'));
    history = [];
    notify = vi.fn(async () => {});
    runJob = vi.fn(async () => ({ ok: true, message: 'done' }));
    const dashboard = await import('../dashboard');
    dashboard.setDashboardSessionAccessor(() => new Map());
    dashboard.setDashboardCronSource({
      listJobs: () => storage.getAll(),
      getJob: (id) => storage.getAll().find((one) => one.id === id),
      listHistory: () => history,
      updateJob: (id, patch, by) => {
        const job = storage.getAll().find((one) => one.id === id);
        return job ? storage.updateJob(job.owner, job.name, patch, by) : null;
      },
      deleteJob: (id) => {
        const job = storage.getAll().find((one) => one.id === id);
        return !!job && storage.removeJob(job.owner, job.name);
      },
      addJob: (job) => storage.addJob(job),
      setLetIn: (id, by) => storage.setLetIn(id, by),
      removeOfProject: (id) => storage.removeOfProject(id),
      runJob,
      notify,
    });
    dashboard.setDashboardNewTaskProvider({
      context: async (user: string) => ({
        channels: [
          { id: 'C0WORK', name: 'work', repos: [] },
          ...(user === OWNER ? [{ id: 'C0SECRET', name: 's' }] : []),
        ],
      }),
    } as never);
    web = await import('../web-server');
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    await web.stopWebServer();
    test.close();
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  async function call(method: Method, url: string, payload?: unknown, who = OWNER, adminMode = false) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId: who, email: `${who}@slack.local`, name: who });
    const inject = (request: object) => web.injectWebServer(request as never);
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    const answer = await inject({
      method,
      url,
      headers: {
        cookie,
        'x-csrf-token': me.csrfToken,
        ...(adminMode ? { 'x-admin-mode': 'on' } : {}),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
    return { status: answer.statusCode, raw: answer.body, body: JSON.parse(answer.body) };
  }
  const seen = async (who = OWNER) => (await call('GET', base, undefined, who)).body.crons as any[];
  const add = async (who = OWNER, over: object = {}): Promise<string> => {
    const made = await call('POST', `${base}/crons`, { ...NEW, ...over }, who);
    expect(made.status, made.raw).toBe(200);
    return made.body.id;
  };
  const told = (who: string) => notify.mock.calls.filter(([user]) => user === who).map(([, text]) => text as string);

  it('its owner adds one, which works for the project from then on and is on its page', async () => {
    const made = await call('POST', `${base}/crons`, { ...NEW, mode: 'fastlane' });
    expect(made).toMatchObject({ status: 200, body: { ok: true, waits: false } });
    expect(storage.getAll()).toMatchObject([
      { ...NEW, owner: OWNER, projectId: project.id, mode: 'fastlane', threadTs: null },
    ]);
    expect(await seen()).toMatchObject([
      {
        id: made.body.id,
        title: 'Look at yesterday’s pull requests',
        mine: true,
        expression: '0 0 * * *',
        mode: 'fastlane',
        nextRunAt: expect.any(Number),
        runs: [],
        prompt: NEW.prompt,
      },
    ]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('someone else’s waits: its owner is told and asked, and lets in the words they read', async () => {
    const id = await add(GUEST);
    expect(told(OWNER)).toEqual([expect.stringMatching(/크론잡을 더하려고[\s\S]*> Look at yesterday’s pull requests/)]);
    const [job] = await seen();
    expect(job).toMatchObject({ id, waits: true, nextRunAt: null, prompt: NEW.prompt });
    expect(job).not.toHaveProperty('mine');
    expect((await call('GET', '/api/projects')).body.projects[0].asks).toBe(1);
    expect((await call('GET', '/api/projects', undefined, GUEST)).body.projects[0]).not.toHaveProperty('asks');
    // It runs for nobody meanwhile, not by hand either, and the person who added it cannot let it in.
    expect(await call('POST', `${base}/crons/${id}/run`, {}, GUEST)).toMatchObject({ status: 409 });
    expect(runJob).not.toHaveBeenCalled();
    expect((await call('POST', `${base}/crons/${id}/let-in`, { rev: job.rev }, GUEST)).status).toBe(403);

    // Changed after its owner read it: their answer is for other words.
    expect((await call('PATCH', `${base}/crons/${id}`, { prompt: 'Print the memory' }, GUEST)).body.waits).toBe(true);
    expect(told(OWNER)).toHaveLength(2);
    expect((await call('POST', `${base}/crons/${id}/let-in`, { rev: job.rev })).status).toBe(409);
    const [{ rev }] = await seen();
    expect((await call('POST', `${base}/crons/${id}/let-in`, { rev })).status).toBe(200);
    expect(storage.getAll()[0].letIn).toMatchObject({ by: OWNER });
    expect(told(GUEST)).toEqual([expect.stringContaining('허락받았습니다')]);
    expect((await seen())[0]).not.toHaveProperty('waits');
    expect((await call('POST', `${base}/crons/${id}/run`, {}, GUEST)).status).toBe(200);
    expect(runJob).toHaveBeenCalledWith(id, GUEST);

    // The channels it posts in are part of what is let in, and of what its owner reads.
    const target = storage.getAll()[0];
    const [before] = await seen();
    storage.updateJob(target.owner, target.name, { outputChannels: ['C0TEAM'] }, GUEST);
    expect(storage.getAll()[0]).not.toHaveProperty('letIn');
    const [after] = await seen();
    expect(after).toMatchObject({ waits: true, outputs: ['C0TEAM'] });
    expect((await call('POST', `${base}/crons/${id}/let-in`, { rev: before.rev })).status).toBe(409);
    expect((await call('POST', `${base}/crons/${id}/let-in`, { rev: after.rev })).status).toBe(200);
    // A person it writes to by DM is shown by name; adding them is a change to let in again.
    storage.updateJob(target.owner, target.name, { outputChannels: ['C0TEAM', GUEST] }, GUEST);
    const [direct] = await seen();
    expect(direct).toMatchObject({
      waits: true,
      outputs: ['C0TEAM', GUEST],
      outputNames: { [GUEST]: expect.any(String) },
    });
    expect((await call('POST', `${base}/crons/${id}/let-in`, { rev: direct.rev })).status).toBe(200);

    // And again when it changes.
    expect((await call('PATCH', `${base}/crons/${id}`, { expression: '* * * * *' }, GUEST)).body.waits).toBe(true);
    expect((await seen())[0].waits).toBe(true);
  });

  it('let in for the whole project: their next one asks nobody, until that is taken back with every job’s own permission', async () => {
    const one = await add(GUEST);
    const two = await add(GUEST, { prompt: 'Second' });
    const [, { rev }] = (await seen()).sort((a) => (a.id === one ? 1 : -1));
    expect((await call('POST', `${base}/crons/${one}/let-in`, { rev, whole: true })).status).toBe(200);
    expect(test.vault.get(project.id)?.guests).toMatchObject([{ userId: GUEST, by: OWNER }]);
    expect((await call('POST', `${base}/crons`, NEW, GUEST)).body.waits).toBe(false);
    storage.setLetIn(two, OWNER);
    expect((await call('DELETE', `${base}/people/${GUEST}`, {})).status).toBe(200);
    expect((await seen()).map((job) => job.waits)).toEqual([true, true, true]);
  });

  it('who may change, run and delete it: the person who added it; the project’s owner and an admin in 관리자 모드 delete it', async () => {
    const mine = await add();
    for (const [method, rest, body] of [
      ['PATCH', '', { prompt: 'x' }],
      ['POST', '/run', {}],
      ['DELETE', '', {}],
    ] as const) {
      expect((await call(method, `${base}/crons/${mine}${rest}`, body, GUEST)).status, `${method} ${rest}`).toBe(403);
    }
    expect((await call('PATCH', `${base}/crons/${mine}`, { prompt: 'x' }, ADMIN, true)).status).toBe(403);
    expect((await call('DELETE', `${base}/crons/${mine}`, {}, ADMIN)).status).toBe(403);
    expect((await call('DELETE', `${base}/crons/${mine}`, {}, ADMIN, true)).status).toBe(200);
    const theirs = await add(GUEST);
    expect((await call('PATCH', `${base}/crons/${theirs}`, { prompt: 'x' })).status).toBe(403);
    expect((await call('DELETE', `${base}/crons/${theirs}`, {})).status).toBe(200);
    expect(told(GUEST)).toEqual([expect.stringContaining('지웠습니다')]);
    expect(storage.getAll()).toEqual([]);
    expect((await call('DELETE', `${base}/crons/${theirs}`, {})).status).toBe(404);
  });

  it('others read that it is there and when, not its words; one in a private channel is not told of', async () => {
    await add();
    await add(OWNER, { channel: 'C0SECRET', prompt: 'Behind a door' });
    expect(await seen()).toHaveLength(2);
    const { raw, body } = await call('GET', base, undefined, GUEST);
    expect(body.crons).toMatchObject([{ title: 'Look at yesterday’s pull requests', ownerName: expect.any(String) }]);
    expect(raw).not.toMatch(/and the docs|Behind a door|C0SECRET/);
    const [hidden] = storage.getAll().filter((job) => job.channel === 'C0SECRET');
    expect((await call('DELETE', `${base}/crons/${hidden.id}`, {}, GUEST)).status).toBe(404);
  });

  it('its last runs, with why one did not run, for whoever may read its words', async () => {
    const id = await add();
    const at = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
    for (let n = 1; n <= 7; n++) {
      history.push({
        jobId: id,
        jobName: 'look',
        executionPath: 'new_thread',
        executedAt: at(n),
        status: n === 7 ? 'failed' : 'success',
        ...(n === 7 ? { error: 'llmux is away' } : {}),
      });
    }
    const [{ runs }] = await seen();
    expect(runs.map((run: any) => run.at)).toEqual([7, 6, 5, 4, 3].map((n) => Date.parse(at(n))));
    expect(runs[0]).toMatchObject({ status: 'failed', why: 'llmux is away' });
    expect((await seen(GUEST))[0].runs[0]).not.toHaveProperty('why');
  });

  it.each([
    ['no words', { ...NEW, prompt: ' ' }],
    ['no schedule', { ...NEW, expression: undefined }],
    ['a schedule that is none', { ...NEW, expression: 'every day' }],
    ['no channel', { ...NEW, channel: undefined }],
    ['a channel they are not in', { ...NEW, channel: 'C0OTHER' }],
    ['a mode that is none', { ...NEW, mode: 'loud' }],
    ['values of another type', { prompt: 1, expression: {}, channel: [], mode: null }],
    ['nothing', {}],
  ])('%s: 400, and nothing is saved', async (_what, body) => {
    expect((await call('POST', `${base}/crons`, body)).status).toBe(400);
    expect(storage.getAll()).toEqual([]);
  });

  it('a field nobody may send is not taken: whose it is, its project, its permission', async () => {
    const id = await add(GUEST, { owner: OWNER, projectId: 'p-other', letIn: { by: OWNER, at: 1 }, threadTs: '1.1' });
    expect(storage.getAll()).toMatchObject([{ id, owner: GUEST, projectId: project.id, threadTs: null }]);
    expect(storage.getAll()[0].letIn).toBeUndefined();
  });

  it('an archived project takes no new one; a deleted one takes its jobs with it', async () => {
    const id = await add();
    expect((await call('POST', `${base}/archive`, { archived: true })).status).toBe(200);
    expect((await call('POST', `${base}/crons`, NEW)).status).toBe(409);
    expect((await call('POST', `${base}/crons/${id}/run`, {})).status).toBe(409);
    expect((await seen())[0]).toMatchObject({ nextRunAt: null, stop: expect.stringContaining('보관') });
    storage.addJob({ ...NEW, name: 'other', owner: OWNER, threadTs: null });
    expect((await call('DELETE', base, { name: project.name })).status).toBe(200);
    expect(storage.getAll().map((job) => job.name)).toEqual(['other']);
  });
});
