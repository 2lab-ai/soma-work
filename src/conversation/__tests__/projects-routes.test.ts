/**
 * The project pages' routes, through the dashboard's own server and sign-in: what each answers its owner, what everyone
 * else may see and do, and what a bad body or a broken file gives. The socket: projects-routes.socket.test.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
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
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => [], latestByTaskId: () => null }),
}));

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';
const NO_ID = 'p-0123456789abcdef';
const NOT_FOUND = '{"error":"프로젝트를 찾을 수 없습니다"}';
const KEY = 'C0WORK-100.000';

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
/** Every route under a project, with a body that would be taken. */
const ROUTES: Array<[Method, string, object?]> = [
  ['GET', ''],
  ['PATCH', '', { rev: 1, patch: { goal: 'Ship it' } }],
  ['GET', '/earlier'],
  ['POST', '/archive', { archived: true }],
  ['POST', '/tasks', { sessionKey: KEY }],
  ['POST', '/tasks/task_1/reopen', {}],
  ['GET', '/memory'],
  ['POST', '/memory', { kind: 'fact', title: 'The API is versioned', body: '' }],
  ['GET', '/memory/m-1'],
  ['PATCH', '/memory/m-1', { rev: 1, title: 'Other words' }],
  ['DELETE', '/memory/m-1', { rev: 1 }],
  ['POST', '/memory/m-1/restore', { rev: 1, version: 1 }],
  ['POST', '/proposals/r-1', { accept: true, rev: 1 }],
  ['POST', '/share', { share: 'all' }],
  ['GET', '/people'],
  ['POST', '/people', { userId: ADMIN }],
  ['DELETE', '/people/U0OTHER1', {}],
  ['POST', '/asks/iap_1', { decision: 'approve' }],
  ['POST', '/crons', { prompt: 'Look again', expression: '0 0 * * *', channel: 'C0WORK' }],
  ['PATCH', '/crons/j-1', { prompt: 'Look twice' }],
  ['DELETE', '/crons/j-1', {}],
  ['POST', '/crons/j-1/run', {}],
  ['POST', '/crons/j-1/let-in', { rev: 'x' }],
  // Last: with the right name it takes the project away.
  ['DELETE', '', { name: 'Release notes' }],
];
/** What everyone signed in gets of a project that is not theirs; the rest is refused with 403. */
const ANYONE = [
  'GET ',
  'POST /tasks',
  'POST /tasks/task_1/reopen',
  'POST /crons',
  'PATCH /crons/j-1',
  'DELETE /crons/j-1',
  'POST /crons/j-1/run',
];
/** What an admin in 관리자 모드 may do besides: let people in and out, and answer those who wait. */
const ADMINS = ['GET /people', 'POST /people', 'DELETE /people/U0OTHER1', 'POST /asks/iap_1', 'POST /crons/j-1/let-in'];
/** What those let in read besides, and everyone once its owner shows all of it. */
const INSIDE = ['GET /memory', 'GET /memory/m-1'];

describe('the project routes', () => {
  let web: typeof import('../web-server');
  let settings: typeof import('../../user-settings-store')['userSettingsStore'];
  let lifecycle: typeof import('../../projects/lifecycle');
  let test: import('../../test-utils/project-vault').TestVault;
  let project: import('../../projects/vault').Project;
  let sessions: Map<string, Record<string, unknown>>;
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
    settings = (await import('../../user-settings-store')).userSettingsStore;
    for (const user of [OWNER, OTHER, ADMIN]) settings.setUserProjects(user, true);
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    base = `/api/projects/${project.id}`;
    lifecycle = await import('../../projects/lifecycle');
    await (await import('../__fixtures__/public-channel')).registerPublicChannel('C0WORK', 'C0DOCS');
    web = await import('../web-server');
    const dashboard = await import('../dashboard');
    sessions = new Map([[KEY, session()]]);
    dashboard.setDashboardSessionAccessor(() => sessions as never);
    lifecycle.setTaskSessions({
      keyOf: (taskId) => [...sessions].find(([, s]) => s.taskId === taskId)?.[0],
      halt: () => undefined,
    });
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    await web.stopWebServer();
    lifecycle.setTaskSessions(undefined);
    test.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  function session(change: Record<string, unknown> = {}) {
    return {
      sessionId: 'sid-1',
      taskId: 'task_1',
      ownerId: OWNER,
      channelId: 'C0WORK',
      threadTs: '100.000',
      state: 'MAIN',
      activityState: 'idle',
      title: 'Write the release notes',
      lastActivity: new Date(),
      ...change,
    };
  }

  const inject = (request: object) => web.injectWebServer(request as never);

  async function signIn(slackUserId: string): Promise<Record<string, string>> {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string };
  }

  async function send(headers: Record<string, string>, method: Method, url: string, payload?: unknown) {
    const answer = await inject({
      method,
      url,
      headers: { ...headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
    const json = String(answer.headers['content-type']).startsWith('application/json');
    return { status: answer.statusCode, raw: answer.body, body: json ? JSON.parse(answer.body) : undefined };
  }
  const call = async (method: Method, url: string, payload?: unknown, who = OWNER) =>
    send(await signIn(who), method, url, payload);
  const memory = () => test.vault.memory(project.id);
  const TASK = { type: 'task', taskId: 'task_1' } as const;

  // ── Who may ──

  describe('who sees it', () => {
    it.each(
      ROUTES,
    )('%s %s %j: one its owner keeps, or whose owner has projects off, is an id that never was', async (method, under, payload) => {
      const unknown = await call(method, `/api/projects/${NO_ID}${under}`, payload);
      expect(unknown).toMatchObject({ status: 404, raw: NOT_FOUND });
      const viewer = { authorization: 'Bearer test-token' };
      expect(await send(viewer, method, base + under, payload)).toEqual(unknown);
      test.vault.setShare(project.id, 'owner');
      for (const headers of [await signIn(OTHER), viewer]) {
        expect(await send(headers, method, base + under, payload)).toEqual(unknown);
      }
      settings.setUserProjects(OWNER, false);
      for (const who of [OWNER, ADMIN]) expect(await call(method, base + under, payload, who)).toEqual(unknown);
      settings.setUserProjects(OWNER, true);
      expect(test.vault.get(project.id)).toMatchObject({ rev: 1, status: 'active', goal: '' });
      expect(memory().view().rev).toBe(0);
    });

    it.each(ROUTES)('%s %s %j: what someone else may ask for of one they see', async (method, under, payload) => {
      const route = `${method} ${under}`;
      const asked = async (headers: Record<string, string>) =>
        (await send(headers, method, base + under, payload)).status;
      const inAdminMode = { ...(await signIn(ADMIN)), 'x-admin-mode': 'on' };
      const refused = { other: await asked(await signIn(OTHER)), admin: await asked(await signIn(ADMIN)) };
      expect(refused.other === 403).toBe(!ANYONE.includes(route));
      // The list of whom to let in is an admin's to read; doing it asks for 관리자 모드.
      expect(refused.admin === 403).toBe(!ANYONE.includes(route) && route !== 'GET /people');
      expect((await asked(inAdminMode)) === 403).toBe(!ANYONE.includes(route) && !ADMINS.includes(route));
      expect(test.vault.get(project.id)).toMatchObject({ rev: 1, status: 'active', goal: '' });
      expect(memory().view().rev).toBe(0);
      test.vault.setShare(project.id, 'all');
      expect((await asked(await signIn(OTHER))) === 403).toBe(!ANYONE.includes(route) && !INSIDE.includes(route));
    });

    it.each(ROUTES)('%s %s %j: no sign-in, no answer about it', async (method, under, payload) => {
      const unknown = await send({}, method, `/api/projects/${NO_ID}${under}`, payload);
      expect(unknown.status).toBe(401);
      expect(await send({}, method, base + under, payload)).toEqual(unknown);
    });

    it('its page: one shell for everyone who sees it, and the same bytes as an id that never was for the others', async () => {
      const own = await call('GET', `/dashboard/projects/${project.id}`);
      expect(own.status).toBe(200);
      const unknown = await call('GET', `/dashboard/projects/${NO_ID}`);
      expect(unknown.status).toBe(404);
      expect(unknown.raw).not.toBe(own.raw);
      for (const who of [OTHER, ADMIN]) {
        expect(await call('GET', `/dashboard/projects/${project.id}`, undefined, who)).toEqual(own);
      }
      test.vault.setShare(project.id, 'owner');
      expect(await call('GET', `/dashboard/projects/${project.id}`, undefined, OTHER)).toEqual(unknown);
      const viewer = { authorization: 'Bearer test-token' };
      expect(await send(viewer, 'GET', `/dashboard/projects/${project.id}`)).toEqual(unknown);
      settings.setUserProjects(OWNER, false);
      expect(await call('GET', `/dashboard/projects/${project.id}`)).toEqual(unknown);
    });

    it('the list and its page: everyone’s projects; to make one asks for projects on', async () => {
      test.project(OTHER, { name: 'Billing' });
      const listed = async (who: string) => {
        const { projects, canCreate } = (await call('GET', '/api/projects', undefined, who)).body;
        return { canCreate, projects: projects.map((row: any) => [row.name, row.mine === true]).sort() };
      };
      const both = (mine: string) => ['Billing', 'Release notes'].map((name) => [name, name === mine]);
      expect(await listed(OWNER)).toEqual({ canCreate: true, projects: both('Release notes') });
      expect(await listed(OTHER)).toEqual({ canCreate: true, projects: both('Billing') });
      settings.setUserProjects(ADMIN, false);
      expect(await listed(ADMIN)).toEqual({ canCreate: false, projects: both('') });
      expect((await call('GET', '/dashboard/projects', undefined, ADMIN)).status).toBe(200);
      expect((await call('POST', '/api/projects', { name: 'x' }, ADMIN)).status).toBe(404);

      // Nothing to see, or nobody who looks.
      settings.setUserProjects(OWNER, false);
      settings.setUserProjects(OTHER, false);
      for (const headers of [{ authorization: 'Bearer test-token' }, await signIn(OWNER)]) {
        expect(await send(headers, 'GET', '/api/projects')).toMatchObject({ status: 404, raw: NOT_FOUND });
        expect(await send(headers, 'POST', '/api/projects', { name: 'x' })).toMatchObject({
          status: 404,
          raw: NOT_FOUND,
        });
        expect((await send(headers, 'GET', '/dashboard/projects')).status).toBe(404);
      }
    });

    it('someone else reads its work and not its words, its people or its private tasks, which nothing counts', async () => {
      test.vault.update(project.id, 1, { goal: 'Ship it', instructions: 'Never say why.', channelId: 'C0SECRET' });
      test.join(project, 'task_8', { title: 'In the open', costUsd: 1, lastActivityAt: 5 });
      test.join(project, 'task_9', { title: 'Behind a door', channelId: 'C0SECRET', costUsd: 2, lastActivityAt: 6 });
      test.vault.allow(project.id, { userId: ADMIN, by: OWNER });
      const { raw, body } = await call('GET', base, undefined, OTHER);
      expect(body).toMatchObject({
        project: { name: 'Release notes', goal: 'Ship it' },
        owner: { id: OWNER },
        can: { own: false, inside: false, instruct: false, manage: false },
        tasks: [{ title: 'In the open', asks: true }],
        counts: { done: 1 },
        costUsd: 1,
      });
      expect(raw).not.toMatch(/Never say why|Behind a door|C0SECRET|guests|memoryRev|people/);
      const [row] = (await call('GET', '/api/projects', undefined, OTHER)).body.projects;
      expect(row).toMatchObject({ counts: { done: 1 }, costUsd: 1 });

      const mine = (await call('GET', base)).body;
      expect(mine).toMatchObject({ costUsd: 3, can: { own: true }, people: [{ userId: ADMIN, whole: {} }] });
      expect(mine.tasks).toHaveLength(2);
      test.vault.setShare(project.id, 'all');
      const shown = await call('GET', base, undefined, OTHER);
      expect(shown.body).toMatchObject({ project: { instructions: 'Never say why.' }, memoryRev: 0 });
      expect(shown.raw).not.toMatch(/Behind a door|C0SECRET/);
    });

    it('what waits for its owner’s answer in the memory is not told to others who read it', async () => {
      test.vault.setShare(project.id, 'all');
      memory().propose('task_1', { target: 'goal', action: 'replace', text: 'Ship it' });
      expect((await call('GET', `${base}/memory`)).body.proposals).toHaveLength(1);
      expect((await call('GET', `${base}/memory`, undefined, OTHER)).body.proposals).toEqual([]);
    });

    it('no write without the CSRF token', async () => {
      const { cookie } = await signIn(OWNER);
      for (const [method, under, payload] of ROUTES.filter(([method]) => method !== 'GET')) {
        expect((await send({ cookie }, method, base + under, payload)).status, `${method} ${under}`).toBe(403);
      }
      expect((await send({ cookie }, 'POST', '/api/projects', { name: 'x' })).status).toBe(403);
      expect(test.vault.get(project.id)).toEqual(project);
      expect(test.vault.ofOwner(OWNER)).toHaveLength(1);
    });
  });

  // ── Who may instruct ──

  it('let in on its page, listed with who did it, and taken back; an admin does the same in 관리자 모드', async () => {
    const people = async () => (await call('GET', base)).body.people;
    expect((await call('GET', `${base}/people`)).body.people.map(({ id }: { id: string }) => id).sort()).toEqual(
      [ADMIN, OTHER].sort(),
    );
    expect((await call('POST', `${base}/people`, { userId: 'U0NOBODY' })).status).toBe(400);
    expect((await call('POST', `${base}/people`, { userId: OTHER })).status).toBe(200);
    expect(await people()).toMatchObject([{ userId: OTHER, whole: {}, tasks: [] }]);
    expect((await call('GET', base, undefined, OTHER)).body.can).toMatchObject({ instruct: true, inside: true });
    expect((await call('DELETE', `${base}/people/${OTHER}`, {})).status).toBe(200);
    expect(await people()).toEqual([]);

    const admin = { ...(await signIn(ADMIN)), 'x-admin-mode': 'on' };
    expect((await send(admin, 'POST', `${base}/people`, { userId: OTHER })).status).toBe(200);
    expect(test.vault.get(project.id)?.guests).toMatchObject([{ userId: OTHER, by: ADMIN }]);
    test.join(project, 'task_1');
    test.vault.disallow(project.id, OTHER);
    test.vault.allow(project.id, { userId: OTHER, by: OWNER }, 'task_1');
    expect(await people()).toMatchObject([{ userId: OTHER, tasks: [{ taskId: 'task_1' }] }]);
    expect((await send(admin, 'DELETE', `${base}/people/${OTHER}`, { taskId: 'task_1' })).status).toBe(200);
    expect(await people()).toEqual([]);
  });

  it('a thread that took a second card is one task among a person’s permissions, and taken back as one', async () => {
    const people = async () => (await call('GET', base)).body.people;
    // `joinNewCard`: a closed task's thread takes a new card, with those who were let into the one before.
    test.join(project, 'task_7', { title: 'Collect the changes', endedAt: 5 });
    test.vault.allow(project.id, { userId: OTHER, by: OWNER }, 'task_7');
    const { allowed } = test.vault.recordOf('task_7') ?? {};
    test.join(project, 'task_8', { title: 'And the late ones', allowed });
    expect((await people())[0].tasks).toEqual([{ taskId: 'task_8', title: 'And the late ones' }]);
    expect((await call('DELETE', `${base}/people/${OTHER}`, { taskId: 'task_8' })).status).toBe(200);
    expect(await people()).toEqual([]);
    expect(test.vault.mayInstruct(project, OTHER, 'task_7')).toBe(false);
  });

  it('an instruction that waits is on its page for its owner, and its sender sees their own; answered there', async () => {
    const approvals = await import('../../instruction-approval');
    const release = vi.fn(async () => {});
    const gate = new approvals.InstructionApprovals({
      storeFile: path.join(test.dir, 'instruction-approvals.json'),
      getSession: () => undefined,
      saveSessions: () => {},
      isTrusted: () => false,
      trust: () => {},
      release,
    });
    approvals.setInstructionApprovals(gate);
    try {
      await gate.hold({
        sessionKey: 'C0WORK-500.000',
        project: { id: project.id },
        thread: { channel: 'C0WORK', threadTs: '500.000' },
        senderId: OTHER,
        senderName: 'Other',
        instruction: { kind: 'message', ts: '500.000', text: 'Fix the docs', at: 1, event: { user: OTHER } },
      });
      const asks = async (who: string) => (await call('GET', base, undefined, who)).body.asks;
      const [ask] = await asks(OWNER);
      expect(ask).toMatchObject({ requesterId: OTHER, requesterName: 'Other', preview: 'Fix the docs', newTask: true });
      expect(await asks(OTHER)).toMatchObject([{ requestId: ask.requestId, mine: true }]);
      expect((await call('GET', '/api/projects')).body.projects[0].asks).toBe(1);
      expect((await call('GET', '/api/projects', undefined, OTHER)).body.projects[0]).not.toHaveProperty('asks');

      const url = `${base}/asks/${ask.requestId}`;
      expect((await call('POST', url, { decision: 'approve_always', revision: 1 })).status).toBe(400);
      expect((await call('POST', url, { decision: 'approve', revision: 1 }, ADMIN)).status).toBe(403);
      expect((await call('POST', url, { decision: 'approve_project', revision: 1 })).status).toBe(200);
      expect(release).toHaveBeenCalledTimes(1);
      expect(test.vault.get(project.id)?.guests).toMatchObject([{ userId: OTHER, by: OWNER }]);
      expect(await asks(OWNER)).toEqual([]);
      expect((await call('POST', url, { decision: 'deny' })).status).toBe(404);
    } finally {
      approvals.setInstructionApprovals(null as never);
    }
  });

  it('someone who may instruct it puts their own task in; anyone else is told there is no such project', async () => {
    sessions.set('C0WORK-200.000', session({ taskId: 'task_2', ownerId: OTHER }));
    const put = async () => (await call('POST', `${base}/tasks`, { sessionKey: 'C0WORK-200.000' }, OTHER)).status;
    expect(await put()).toBe(404);
    test.vault.allow(project.id, { userId: OTHER, by: OWNER });
    expect(await put()).toBe(200);
    const [task] = (await call('GET', base)).body.tasks;
    expect(task).toMatchObject({ taskId: 'task_2', ownerId: OTHER });
  });

  // ── A project ──

  it('made, listed and read: its fields, its tasks, the list beside it', async () => {
    const made = await call('POST', '/api/projects', {
      name: '  Docs   site ',
      goal: 'One place to read',
      instructions: 'Short sentences.',
      channelId: 'C0DOCS',
      repo: 'acme/docs',
      model: 'opus',
      effort: 'high',
      chatModel: 'sonnet',
      chatEffort: 'low',
      // Not the page's to say.
      ownerId: OTHER,
      status: 'archived',
      id: NO_ID,
    });
    expect(made).toMatchObject({ status: 200, body: { ok: true, redacted: false } });
    const { project: docs } = made.body;
    expect(docs).toMatchObject({
      name: 'Docs site',
      goal: 'One place to read',
      instructions: 'Short sentences.',
      channelId: 'C0DOCS',
      repo: 'acme/docs',
      model: 'opus',
      effort: 'high',
      chatModel: 'sonnet',
      chatEffort: 'low',
      ownerId: OWNER,
      status: 'active',
      rev: 1,
    });
    expect(docs.id).not.toBe(NO_ID);
    expect(docs).not.toHaveProperty('earlier');

    const list = (await call('GET', '/api/projects')).body.projects;
    expect(list.map(({ id }: { id: string }) => id).sort()).toEqual([docs.id, project.id].sort());
    expect(list.find(({ id }: { id: string }) => id === docs.id)).toMatchObject({
      name: 'Docs site',
      goal: 'One place to read',
      status: 'active',
      counts: { answer: 0, review: 0, running: 0, resting: 0, done: 0 },
      costUsd: 0,
    });

    test.join(project, 'task_0', { title: 'Collect the changes', result: 'Collected', lastActivityAt: 5, costUsd: 2 });
    const view = (await call('GET', base)).body;
    expect(view).toMatchObject({
      project: { id: project.id, name: 'Release notes', rev: 1 },
      tasks: [{ taskId: 'task_0', title: 'Collect the changes', result: 'Collected', group: 'done' }],
      counts: { done: 1 },
      costUsd: 2,
      memoryRev: 0,
    });
    expect(view.projects).toHaveLength(2);
  });

  it('the list has the last used first: a task’s activity counts', async () => {
    const now = Date.now();
    const other = test.project(OWNER, { name: 'Docs site' });
    const names = async () =>
      (await call('GET', '/api/projects')).body.projects.map(({ name }: { name: string }) => name);
    test.join(other, 'task_0', { lastActivityAt: now + 60_000 });
    expect(await names()).toEqual(['Docs site', 'Release notes']);
    test.join(project, 'task_9', { lastActivityAt: now + 120_000 });
    expect(await names()).toEqual(['Release notes', 'Docs site']);
  });

  it('a name too long, or none: 400 and nothing is made', async () => {
    for (const name of [undefined, '', '   ', 'x'.repeat(81)]) {
      expect(await call('POST', '/api/projects', { name })).toMatchObject({ status: 400, body: { reason: 'invalid' } });
    }
    expect(test.vault.ofOwner(OWNER)).toHaveLength(1);
  });

  it('changed: the earlier texts are kept, a stale page is told and shown the latest', async () => {
    const first = await call('PATCH', base, { rev: 1, patch: { goal: 'One' } });
    expect(first).toMatchObject({ status: 200, body: { ok: true, project: { goal: 'One', rev: 2 } } });
    const stale = await call('PATCH', base, { rev: 1, patch: { goal: 'Two' } });
    expect(stale).toMatchObject({
      status: 409,
      body: { error: '다른 곳에서 먼저 바뀌었습니다', reason: 'conflict', project: { goal: 'One', rev: 2 } },
    });
    expect(stale.body.project).not.toHaveProperty('earlier');
    expect((await call('PATCH', base, { rev: 2, patch: { goal: 'Two' } })).status).toBe(200);
    expect((await call('GET', `${base}/earlier`)).body.earlier).toMatchObject([
      { rev: 2, goal: 'One' },
      { rev: 1, goal: '' },
    ]);
  });

  it('a change that says nothing is refused, and is no change', async () => {
    for (const patch of [undefined, null, {}, [], 'goal', { ownerId: OTHER, status: 'archived' }]) {
      expect((await call('PATCH', base, { rev: 1, patch })).status).toBe(400);
    }
    expect(test.vault.get(project.id)).toEqual(project);
  });

  it('archived: closed to changes until it is brought back, and says how many tasks did not stop', async () => {
    test.join(project, 'task_1', { sessionKey: KEY });
    lifecycle.setTaskSessions({
      keyOf: () => KEY,
      halt: () => {
        throw new Error('no turn to stop');
      },
    });
    const proposed = memory().propose('task_1', { target: 'goal', action: 'replace', text: 'Ship it' });
    const id = proposed.ok ? proposed.proposal.id : '';
    expect(await call('POST', `${base}/archive`, { archived: true })).toMatchObject({
      status: 200,
      body: { ok: true, project: { status: 'archived' }, notStopped: 1 },
    });
    const { rev } = test.vault.get(project.id) as { rev: number };
    const refused = { status: 409, body: { error: '보관한 프로젝트입니다. 먼저 되살려 주세요' } };
    expect(await call('PATCH', base, { rev, patch: { goal: 'x' } })).toMatchObject(refused);
    expect(await call('POST', `${base}/memory`, { kind: 'fact', title: 'x', body: '' })).toMatchObject(refused);
    expect(await call('POST', `${base}/proposals/${id}`, { accept: true, rev })).toMatchObject(refused);
    expect(await call('POST', `${base}/proposals/${id}`, { accept: false })).toMatchObject(refused);
    expect(await call('POST', `${base}/tasks`, { sessionKey: KEY })).toMatchObject(refused);
    expect((await call('GET', base)).body.project.status).toBe('archived');
    expect((await call('GET', `${base}/memory`)).body.proposals).toHaveLength(1);

    expect(await call('POST', `${base}/archive`, { archived: false })).toMatchObject({
      status: 200,
      body: { project: { status: 'active' }, notStopped: 0 },
    });
  });

  it('deleted only with its name typed in full; then it is not there', async () => {
    for (const name of [undefined, '', 'release notes', 'Release notes ', ['Release notes'], { name: 'x' }]) {
      const answer = await call('DELETE', base, { name });
      expect(answer).toMatchObject({ status: 400, body: { error: expect.stringContaining('이름') } });
    }
    expect((await call('DELETE', base)).status).toBe(400);
    expect(test.vault.get(project.id)).toBeDefined();

    expect(await call('DELETE', base, { name: 'Release notes' })).toMatchObject({
      status: 200,
      raw: '{"ok":true,"notStopped":0}',
    });
    expect(await call('GET', base)).toMatchObject({ status: 404, raw: NOT_FOUND });
    expect((await call('GET', '/api/projects')).body).toEqual({ projects: [], canCreate: true });
  });

  // ── 프로젝트에 넣기 ──

  it('a task of the owner’s that runs already is put in, for good', async () => {
    expect(await call('POST', `${base}/tasks`, { sessionKey: KEY })).toMatchObject({ status: 200, body: { ok: true } });
    expect((await call('GET', base)).body.tasks).toMatchObject([
      { taskId: 'task_1', sessionKey: KEY, title: 'Write the release notes', joinedLate: true },
    ]);
    const other = test.project(OWNER, { name: 'Another' });
    for (const id of [project.id, other.id]) {
      expect(await call('POST', `/api/projects/${id}/tasks`, { sessionKey: KEY })).toMatchObject({
        status: 409,
        body: { error: expect.stringContaining('이미') },
      });
    }
  });

  it('where a sandbox can be off, one is put in once it rests: what runs or comes may be outside, whoever asks', async () => {
    const put = () => call('POST', `${base}/tasks`, { sessionKey: KEY });
    const dashboard = await import('../dashboard');
    const { whileOnTheWay } = await import('../../dashboard-sends');
    const line: { state: string }[] = [];
    let busy = false;
    dashboard.setDashboardFollowupHandler({ busy: () => busy, view: () => ({ items: line }) } as never);
    // The person's own sandbox is on: the turn may be another's, or from before they turned it on again.
    process.env.SOMA_SANDBOX_OFF_ALLOWED = 'true';
    const works = { status: 409, body: { error: expect.stringContaining('끝난 뒤에') } };

    sessions.set(KEY, session({ activityState: 'working' }));
    expect(await put()).toMatchObject(works);
    sessions.set(KEY, session());
    // Its turn is about to start, or held open for its background work.
    busy = true;
    expect(await put()).toMatchObject(works);
    busy = false;
    // Words that were taken before wait in its line.
    line.push({ state: 'queued' });
    expect(await put()).toMatchObject(works);
    line.length = 0;
    // Or they are on their way into its thread: a viewer token's go in as its owner's.
    let arrive = () => {};
    const sent = whileOnTheWay(KEY, () => new Promise<void>((resolve) => (arrive = resolve)));
    expect(await put()).toMatchObject(works);
    expect(test.vault.tasks(project.id)).toEqual([]);
    arrive();
    await sent;
    expect((await put()).status).toBe(200);

    // Where every task is in a sandbox, one at work is put in as before.
    delete process.env.SOMA_SANDBOX_OFF_ALLOWED;
    sessions.set('C0WORK-200.000', session({ taskId: 'task_2', activityState: 'working' }));
    expect((await call('POST', `${base}/tasks`, { sessionKey: 'C0WORK-200.000' })).status).toBe(200);
  });

  it('with this instance’s prefix on its key too, and not with another’s', async () => {
    (await import('../dashboard')).setSelfInstanceEnv({ instanceName: 'here', port: 1, host: '127.0.0.1' } as never);
    expect((await call('POST', `${base}/tasks`, { sessionKey: `there::${KEY}` })).status).toBe(404);
    expect((await call('POST', `${base}/tasks`, { sessionKey: `here::${KEY}` })).status).toBe(200);
  });

  it('somebody else’s task, an unknown or closed one: 404, and it says no more', async () => {
    sessions.set('C0WORK-200.000', session({ taskId: 'task_2', ownerId: OTHER }));
    sessions.set('C0WORK-300.000', session({ taskId: 'task_3', terminated: true }));
    const unknown = await call('POST', `${base}/tasks`, { sessionKey: 'C0WORK-999.000' });
    expect(unknown).toMatchObject({ status: 404, body: { error: '작업을 찾을 수 없습니다' } });
    for (const key of ['C0WORK-200.000', 'C0WORK-300.000', '', '__proto__', null, 7, [KEY], { key: KEY }]) {
      expect(await call('POST', `${base}/tasks`, { sessionKey: key })).toEqual(unknown);
    }
    expect(test.vault.tasks(project.id)).toEqual([]);
  });

  it('a closed task is opened again by who may instruct it, and says why it cannot', async () => {
    const opened: string[] = [];
    const reopen = await import('../../projects/reopen');
    reopen.setTaskReviver({
      revive: (key) => (opened.push(key), { ok: true, sessionKey: key, starred: false, revived: true }),
      restore: () => ({ ok: false, code: 'transcript_missing', message: '대화 기록이 없어요' }),
      taskIdAt: () => 'task_1',
    });
    const about = { conversationId: 'conv-1', endedAt: 5 };
    test.join(project, 'task_1', { ...about, sessionKey: KEY, threadTs: '100.000' });
    test.join(project, 'task_2', { ...about, sessionKey: 'C0WORK-200.000', title: 'Closed' });
    test.join(project, 'task_3', { sessionKey: 'C0WORK-300.000', title: 'Never ran', endedAt: 5 });
    test.join(project, 'task_4', { ...about, sessionKey: 'C0SECRET-1.0', channelId: 'C0SECRET', ownerId: ADMIN });
    const offered = async (who: string) =>
      (await call('GET', base, undefined, who)).body.tasks
        .filter((task: any) => task.reopen)
        .map((task: any) => task.taskId);
    expect(await offered(OWNER)).toEqual(['task_2']);
    expect(await offered(OTHER)).toEqual([]);

    const at = (id: string) => `${base}/tasks/${id}/reopen`;
    expect(await call('POST', at('task_1'), {})).toMatchObject({
      status: 200,
      body: { ok: true, taskId: 'task_1', sessionKey: KEY, reopened: true },
    });
    expect(await call('POST', at('task_1'), {}, OTHER)).toMatchObject({ status: 403 });
    expect(opened).toEqual([KEY]);
    const admin = { ...(await signIn(ADMIN)), 'x-admin-mode': 'on' };
    expect(await send(await signIn(ADMIN), 'POST', at('task_1'), {})).toMatchObject({ status: 403 });
    expect(await send(admin, 'POST', at('task_1'), {})).toMatchObject({ status: 200 });
    // Nothing of a conversation the project's owner is not in: not its card either.
    expect(await call('POST', at('task_4'), {})).toMatchObject({ status: 404 });
    expect(await call('POST', at('task_9'), {})).toMatchObject({ status: 404 });
    expect(await call('POST', at('task_2'), {})).toMatchObject({ status: 409, body: { code: 'no_conversation' } });
    test.vault.setArchived(project.id, true);
    expect(await offered(OWNER)).toEqual([]);
    expect(await call('POST', at('task_1'), {})).toMatchObject({ status: 409, body: { code: 'archived' } });
    reopen.setTaskReviver(undefined);
  });

  it('an epic, an epic’s child, an incident, a task on a node: 409', async () => {
    for (const change of [
      { kind: 'epic' },
      { parentTaskId: 'task_9' },
      { incidentRequest: {} },
      { nodePlacement: { nodeId: 'n1', workDir: '/x' } },
    ]) {
      sessions.set(KEY, session(change));
      expect((await call('POST', `${base}/tasks`, { sessionKey: KEY })).status, JSON.stringify(change)).toBe(409);
    }
    expect(test.vault.tasks(project.id)).toEqual([]);
  });

  // ── Memory ──

  it('an item: made, read with its earlier versions, changed, pinned, taken away and put back', async () => {
    const made = await call('POST', `${base}/memory`, { kind: 'decision', title: 'One API', body: 'REST only' });
    expect(made).toMatchObject({
      status: 200,
      body: {
        item: { kind: 'decision', title: 'One API', body: 'REST only', author: { type: 'user', userId: OWNER } },
      },
    });
    const { id, rev } = made.body.item;
    const url = `${base}/memory/${id}`;
    const edited = await call('PATCH', url, { rev, body: 'REST and events' });
    expect(edited.body.item).toMatchObject({ title: 'One API', body: 'REST and events', pinned: false });
    const pinned = await call('PATCH', url, { rev: edited.body.item.rev, pinned: true });
    expect(pinned.body.item).toMatchObject({ body: 'REST and events', pinned: true });
    // The list carries what each version was called; one item carries their words.
    expect(pinned.body.item.earlier[0]).not.toHaveProperty('body');
    expect((await call('GET', url)).body.item.earlier).toMatchObject([
      { body: 'REST only' },
      { body: 'REST and events' },
    ]);

    const gone = await call('DELETE', url, { rev: pinned.body.item.rev });
    expect(gone.status).toBe(200);
    const listed = (await call('GET', `${base}/memory`)).body;
    expect(listed).toMatchObject({ items: [], deleted: [{ id, deleted: true }], usage: { chars: 0 } });
    expect((await call('GET', url)).status).toBe(200);
    expect((await call('PATCH', url, { rev: gone.body.item.rev, body: 'x' })).status).toBe(404);

    const back = await call('POST', `${url}/restore`, { rev: gone.body.item.rev, version: rev });
    expect(back).toMatchObject({
      status: 200,
      body: { item: { id, title: 'One API', body: 'REST only', pinned: true } },
    });
    expect((await call('GET', base)).body.memoryRev).toBe((await call('GET', `${base}/memory`)).body.rev);
  });

  it('a page that had read an older version is told and shown the latest', async () => {
    const saved = memory().add(TASK, { kind: 'fact', title: 'The API is versioned', body: '' });
    if (!saved.ok) throw new Error(saved.message);
    const { id, rev } = saved.item;
    const url = `${base}/memory/${id}`;
    memory().edit(TASK, id, rev, { body: 'Since v2' });
    for (const answer of [
      await call('PATCH', url, { rev, title: 'Mine' }),
      await call('PATCH', url, { rev, pinned: true }),
      await call('PATCH', url, { title: 'No revision' }),
      await call('PATCH', url, { rev: String(rev), title: 'A text' }),
      await call('DELETE', url, { rev }),
      await call('POST', `${url}/restore`, { rev, version: rev }),
    ]) {
      expect(answer).toMatchObject({
        status: 409,
        body: { reason: 'conflict', error: '다른 곳에서 먼저 바뀌었습니다', item: { id, body: 'Since v2' } },
      });
    }
  });

  it('an edit that says nothing is refused: a task’s item stays the task’s to change', async () => {
    const saved = memory().add(TASK, { kind: 'fact', title: 'The API is versioned', body: '' });
    if (!saved.ok) throw new Error(saved.message);
    const { id, rev } = saved.item;
    for (const change of [{}, { pinned: 'yes' }, { title: null, body: null }]) {
      expect((await call('PATCH', `${base}/memory/${id}`, { rev, ...change })).status).toBe(400);
    }
    expect(memory().get(id)).toMatchObject({ rev, author: TASK });
  });

  it('each item says how much of that limit it takes, and together they are the whole', async () => {
    const add = async (kind: string, title: string, body: string) =>
      (await call('POST', `${base}/memory`, { kind, title, body })).body.item;
    const decision = await add('decision', 'One API', 'REST only\nNo SOAP\nJSON bodies');
    const fact = await add('fact', 'The API is versioned', 'Only the title of a fact is always read');
    expect(fact.chars).toBeLessThan(decision.chars);
    const view = (await call('GET', `${base}/memory`)).body;
    const chars = (id: string) => view.items.find((item: { id: string }) => item.id === id).chars;
    expect([chars(decision.id), chars(fact.id)]).toEqual([decision.chars, fact.chars]);
    expect(view.usage.chars).toBe(decision.chars + fact.chars);
  });

  it('what every task reads has a limit: refused with how full it is, and nothing is saved', async () => {
    for (const title of ['One', 'Two']) {
      memory().add({ type: 'user', userId: OWNER }, { kind: 'decision', title, body: 'x'.repeat(3_900) });
    }
    const answer = await call('POST', `${base}/memory`, { kind: 'decision', title: 'Three', body: 'x'.repeat(900) });
    expect(answer).toMatchObject({
      status: 400,
      body: { reason: 'over-limit', error: expect.stringContaining('저장하지 않았습니다'), usage: { limit: 8_000 } },
    });
    expect(memory().view().items).toHaveLength(2);
  });

  // ── Proposals ──

  it('a task’s proposal for an owner’s item: accepted, the words are the owner’s', async () => {
    const mine = memory().add({ type: 'user', userId: OWNER }, { kind: 'decision', title: 'One API', body: 'REST' });
    if (!mine.ok) throw new Error(mine.message);
    const { id, rev } = mine.item;
    memory().edit(TASK, id, rev, { body: 'REST and events' }, 'It has events now');
    const [proposal] = (await call('GET', `${base}/memory`)).body.proposals;
    expect(proposal).toMatchObject({ target: { itemId: id }, text: 'REST and events', reason: 'It has events now' });
    const url = `${base}/proposals/${proposal.id}`;
    expect(await call('POST', url, { accept: true, rev: rev + 7 })).toMatchObject({
      status: 409,
      body: { reason: 'conflict', item: { id, body: 'REST' } },
    });
    expect((await call('POST', url, { accept: true, rev })).status).toBe(200);
    expect(memory().get(id)).toMatchObject({ body: 'REST and events', author: { type: 'user', userId: OWNER } });
    expect(await call('POST', url, { accept: true, rev })).toMatchObject({
      status: 404,
      body: { error: '이미 답했거나 없어진 제안입니다' },
    });
  });

  it('a proposal for the instructions: added to them, or turned down', async () => {
    test.vault.update(project.id, 1, { instructions: 'Short sentences.' });
    for (const text of ['Say why.', 'Never say why.']) {
      memory().propose('task_1', { target: 'instructions', action: 'append', text });
    }
    const [first, second] = memory().view().proposals;
    expect(await call('POST', `${base}/proposals/${first.id}`, { accept: true, rev: 1 })).toMatchObject({
      status: 409,
      body: { reason: 'conflict', project: { instructions: 'Short sentences.' } },
    });
    expect((await call('POST', `${base}/proposals/${first.id}`, { accept: true, rev: 2 })).status).toBe(200);
    expect((await call('POST', `${base}/proposals/${second.id}`, { accept: false })).status).toBe(200);
    expect(test.vault.get(project.id)?.instructions).toBe('Short sentences.\n\nSay why.');
    expect(memory().view().proposals).toEqual([]);
  });

  it('words that are there already, from an answer that stopped halfway, are not added twice', async () => {
    memory().propose('task_1', { target: 'instructions', action: 'append', text: 'Say why.' });
    const [proposal] = memory().view().proposals;
    test.vault.update(project.id, 1, { instructions: 'Short sentences.\n\nSay why.' });
    expect((await call('POST', `${base}/proposals/${proposal.id}`, { accept: true, rev: 2 })).status).toBe(200);
    expect(test.vault.get(project.id)?.instructions).toBe('Short sentences.\n\nSay why.');
    expect(memory().view().proposals).toEqual([]);
  });

  it('one that no longer fits says why and stays', async () => {
    test.vault.update(project.id, 1, { instructions: 'x'.repeat(15_990) });
    memory().propose('task_1', { target: 'instructions', action: 'append', text: 'Say why, always.' });
    const [proposal] = memory().view().proposals;
    expect(await call('POST', `${base}/proposals/${proposal.id}`, { accept: true, rev: 2 })).toMatchObject({
      status: 400,
      body: { error: '지침은 16000자까지 쓸 수 있습니다' },
    });
    expect(memory().view().proposals).toHaveLength(1);
  });

  // ── Bodies nobody meant ──

  const ODD: unknown[] = [[], ['x'], 7, -1, null, true, 'x', {}, { a: { b: [1] } }, { toString: 1, valueOf: 1 }];
  const PROJECT_FIELDS = 'name goal instructions channelId repo model effort chatModel chatEffort'.split(' ');
  const FIELDS: Record<string, string[]> = {
    PATCH: ['rev', 'patch'],
    '/archive': ['archived'],
    DELETE: ['name'],
    '/tasks': ['sessionKey'],
    '/memory': ['kind', 'title', 'body'],
    '/memory/:item': ['rev', 'kind', 'title', 'body', 'pinned'],
    '/restore': ['rev', 'version'],
    '/proposals': ['accept', 'rev'],
    '/share': ['share'],
    '/people': ['userId', 'taskId'],
    '/asks': ['decision', 'revision'],
  };

  it('values of another type are refused, never a 500', async () => {
    const owner = await signIn(OWNER);
    const mine = memory().add(
      { type: 'user', userId: OWNER },
      { kind: 'fact', title: 'The API is versioned', body: '' },
    );
    if (!mine.ok) throw new Error(mine.message);
    const item = `${base}/memory/${mine.item.id}`;
    memory().propose('task_1', { target: 'goal', action: 'replace', text: 'Ship it' });
    const proposal = `${base}/proposals/${memory().view().proposals[0].id}`;
    const routes: Array<[Method, string, string[]]> = [
      ['PATCH', base, FIELDS.PATCH],
      ['POST', `${base}/archive`, FIELDS['/archive']],
      ['DELETE', base, FIELDS.DELETE],
      ['POST', `${base}/tasks`, FIELDS['/tasks']],
      ['POST', `${base}/memory`, FIELDS['/memory']],
      ['PATCH', item, FIELDS['/memory/:item']],
      ['DELETE', item, ['rev']],
      ['POST', `${item}/restore`, FIELDS['/restore']],
      ['POST', proposal, FIELDS['/proposals']],
      ['POST', `${base}/share`, FIELDS['/share']],
      ['POST', `${base}/people`, FIELDS['/people']],
      ['DELETE', `${base}/people/${OTHER}`, FIELDS['/people']],
      ['POST', `${base}/asks/iap_1`, FIELDS['/asks']],
      ['POST', '/api/projects', PROJECT_FIELDS],
    ];
    const good: Record<string, unknown> = {
      name: 'Another',
      title: 'Words',
      body: 'Words',
      kind: 'fact',
      sessionKey: 'C0WORK-999.000',
    };
    const failed: string[] = [];
    const note = (method: string, url: string, body: unknown, status: number) => {
      if (status >= 500) failed.push(`${method} ${url} ${JSON.stringify(body)}: ${status}`);
    };
    for (const [method, url, fields] of routes) {
      const present = () => ({
        ...good,
        rev: memory().get(mine.item.id)?.rev ?? 1,
        version: mine.item.rev,
      });
      for (const body of ODD) note(method, url, body, (await send(owner, method, url, body)).status);
      note(method, url, undefined, (await send(owner, method, url)).status);
      for (const field of fields) {
        for (const value of ODD) {
          // That is a good one: the project would be closed to everything after it.
          if (field === 'archived' && value === true) continue;
          // A new project's fields are tried without making a hundred of them.
          const body = {
            ...present(),
            ...(url === '/api/projects' && field !== 'name' ? { name: '' } : {}),
            [field]: value,
          };
          note(method, url, body, (await send(owner, method, url, body)).status);
        }
      }
    }
    for (const field of PROJECT_FIELDS) {
      for (const value of ODD) {
        const body = { rev: test.vault.get(project.id)?.rev, patch: { [field]: value } };
        note('PATCH', base, body, (await send(owner, 'PATCH', base, body)).status);
      }
    }
    expect(failed).toEqual([]);
    expect(test.vault.get(project.id)).toMatchObject({ ownerId: OWNER, status: 'active' });
    expect(memory().get(mine.item.id)).toBeDefined();
  }, 60_000);

  it('a body with __proto__, no JSON, or none at all: 4xx', async () => {
    const owner = { ...(await signIn(OWNER)), 'content-type': 'application/json' };
    for (const payload of ['{"rev":1,"patch":{"__proto__":{"name":"x"}}}', '{"__proto__":{"name":"x"}}', '{', '']) {
      for (const [method, under] of ROUTES.filter(([method]) => method !== 'GET')) {
        const { statusCode } = await inject({ method, url: base + under, headers: owner, payload });
        expect(statusCode, `${method} ${under} ${payload}`).toBeGreaterThanOrEqual(400);
        expect(statusCode, `${method} ${under} ${payload}`).toBeLessThan(500);
      }
    }
    expect(test.vault.get(project.id)).toEqual(project);
  });

  it.each([
    '__proto__',
    'constructor',
    '..%2f..%2fetc',
    '%00',
    'p-0123456789ABCDEF',
  ])('%s is no project', async (id) => {
    expect(await call('GET', `/api/projects/${id}`)).toMatchObject({ status: 404, raw: NOT_FOUND });
    expect((await call('GET', `/dashboard/projects/${id}`)).status).toBe(404);
  });

  // ── Files that cannot be read ──

  it('a broken memory file: said so where the memory is asked for; the page itself still answers', async () => {
    memory().add(TASK, { kind: 'fact', title: 'The API is versioned', body: '' });
    const dir = path.join(test.dir, 'project-vault', project.id);
    for (const name of fs.readdirSync(dir).filter((file) => file.startsWith('memory.json'))) {
      fs.writeFileSync(path.join(dir, name), '{ broken');
    }
    const broken = { status: 500, body: { error: expect.stringContaining('프로젝트 파일을 읽거나 쓰지 못했습니다') } };
    expect(await call('GET', `${base}/memory`)).toMatchObject(broken);
    expect(await call('GET', `${base}/memory/m-1`)).toMatchObject(broken);
    expect(await call('POST', `${base}/memory`, { kind: 'fact', title: 'x', body: '' })).toMatchObject(broken);
    expect(await call('POST', `${base}/proposals/r-1`, { accept: true, rev: 1 })).toMatchObject(broken);
    expect(await call('GET', base)).toMatchObject({
      status: 200,
      body: { project: { id: project.id }, memoryRev: null },
    });
    // Not written over.
    expect(fs.readFileSync(path.join(dir, 'memory.json'), 'utf8')).toBe('{ broken');
  });

  it('a vault that cannot be read: a clear 500 on every route, without the server’s paths', async () => {
    test.breakVault();
    const answers = [
      await call('GET', '/api/projects'),
      await call('POST', '/api/projects', { name: 'x' }),
      await call('GET', '/dashboard/projects/p-0123456789abcdef'),
    ];
    for (const [method, under, payload] of ROUTES) answers.push(await call(method, base + under, payload));
    for (const { status, raw } of answers) {
      expect(status).toBe(500);
      expect(raw).toBe('{"error":"프로젝트 파일을 읽거나 쓰지 못했습니다. 관리자에게 봇 로그 확인을 요청해 주세요"}');
    }
    // The rest of the dashboard does not ask the projects who is signed in.
    settings.setUserProjects(OTHER, false);
    expect((await send(await signIn(OTHER), 'GET', '/auth/me')).status).toBe(200);
  });
});
