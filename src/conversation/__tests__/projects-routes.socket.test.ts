/**
 * The project pages' socket (`/ws/projects`): what the GET answers, sent again when it changes and only then, at most
 * once a second; closed when the project is no longer the person's, when their sign-in ends, and to everybody else.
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

const pageSocket = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock('../page-socket', async (importOriginal) => {
  const real = await importOriginal<typeof import('../page-socket')>();
  return {
    ...real,
    sendToPage: (...args: Parameters<typeof real.sendToPage>) => {
      pageSocket.sent.push(args[1]);
      real.sendToPage(...args);
    },
  };
});

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';
const HOST = 'agents.example';
const KEY = 'C0WORK-100.000';

interface Page {
  messages: Array<{ type: string; view?: any; at: number }>;
  closed(): { code: number; reason: string } | undefined;
  leave(): void;
}

describe('the project pages’ socket', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let settings: typeof import('../../user-settings-store')['userSettingsStore'];
  let lifecycle: typeof import('../../projects/lifecycle');
  let test: import('../../test-utils/project-vault').TestVault;
  let project: import('../../projects/vault').Project;
  let base = '';
  let session: Record<string, unknown>;
  let pages: Page[] = [];
  const env = { ...process.env };

  beforeAll(async () => {
    await import('../web-server');
    await import('../dashboard');
  }, 300_000);

  beforeEach(async () => {
    vi.resetModules();
    mockConfig.oauth.jwtExpiresIn = 604800;
    process.env.ADMIN_USERS = ADMIN;
    (await import('../../admin-utils')).resetAdminUsersCache();
    settings = (await import('../../user-settings-store')).userSettingsStore;
    for (const user of [OWNER, OTHER, ADMIN]) settings.setUserProjects(user, true);
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    base = `/api/projects/${project.id}`;
    test.join(project, 'task_1', { sessionKey: KEY });
    lifecycle = await import('../../projects/lifecycle');
    await (await import('../__fixtures__/public-channel')).registerPublicChannel('C0WORK');
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    session = {
      sessionId: 'sid-1',
      taskId: 'task_1',
      ownerId: OWNER,
      channelId: 'C0WORK',
      threadTs: '100.000',
      state: 'MAIN',
      activityState: 'idle',
      title: 'Write the release notes',
      lastActivity: new Date(1_790_000_000_000),
    };
    dashboard.setDashboardSessionAccessor(() => new Map([[KEY, session]]) as never);
    lifecycle.setTaskSessions({ keyOf: () => KEY, halt: () => undefined });
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    for (const page of pages) page.leave();
    pages = [];
    await web.stopWebServer();
    lifecycle.setTaskSessions(undefined);
    test.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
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

  async function open(headers: Record<string, string>, query = `?id=${project.id}`): Promise<Page> {
    const messages: Page['messages'] = [];
    let closed: { code: number; reason: string } | undefined;
    const socket = await web.injectWebServerWS(
      `/ws/projects${query}`,
      { headers: { host: HOST, origin: `https://${HOST}`, ...headers } },
      (ws) => {
        ws.on('message', (data) => messages.push({ ...JSON.parse(String(data)), at: Date.now() }));
        ws.on('close', (code, reason) => {
          closed = { code, reason: String(reason) };
        });
      },
    );
    const page: Page = {
      messages,
      // The in-process connection stays up after the close frame: end it, and the socket tells the code it was given.
      closed: () => {
        if (!closed && socket.readyState === socket.CLOSING) socket.terminate();
        return closed;
      },
      leave: () => socket.terminate(),
    };
    pages.push(page);
    return page;
  }

  async function write(
    headers: Record<string, string>,
    method: 'POST' | 'PATCH' | 'DELETE',
    url: string,
    body: object,
  ) {
    const answer = await inject({ method, url, headers, payload: body });
    expect(answer.statusCode, answer.body).toBe(200);
  }

  const until = (check: () => void) => vi.waitFor(check, { timeout: 4_000, interval: 20 });
  const last = (page: Page) => page.messages[page.messages.length - 1];
  const beat = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it('the project first, as the GET answers it', async () => {
    const owner = await signIn(OWNER);
    const page = await open(owner);
    await until(() => expect(page.messages).toHaveLength(1));
    const answer = await inject({ method: 'GET', url: base, headers: owner });
    expect(page.messages[0]).toMatchObject({ type: 'view', view: JSON.parse(answer.body) });
    expect(page.messages[0].view.tasks).toMatchObject([{ taskId: 'task_1', sessionKey: KEY }]);
    // By the way that cuts off a page which does not read (page-socket.ts).
    expect(pageSocket.sent.map((message) => JSON.parse(message).view)).toContainEqual(page.messages[0].view);
  });

  it('the list, without an id', async () => {
    const page = await open(await signIn(OWNER), '');
    await until(() => expect(page.messages).toHaveLength(1));
    expect(page.messages[0].view).toEqual({ projects: [expect.objectContaining({ id: project.id })], canCreate: true });
  });

  it('again after a change of the project, of its memory and of its tasks; not when nothing of it changed', async () => {
    const owner = await signIn(OWNER);
    const page = await open(owner);
    await until(() => expect(page.messages).toHaveLength(1));

    await write(owner, 'PATCH', base, { rev: 1, patch: { goal: 'Ship it' } });
    await until(() => expect(page.messages).toHaveLength(2));
    expect(page.messages[1].view.project.goal).toBe('Ship it');

    await write(owner, 'POST', `${base}/memory`, { kind: 'fact', title: 'The API is versioned', body: '' });
    await until(() => expect(page.messages).toHaveLength(3));
    expect(page.messages[2].view.memoryRev).toBe(1);

    session.activityState = 'working';
    dashboard.broadcastSessionUpdate();
    await until(() => expect(page.messages).toHaveLength(4));
    expect(page.messages[3].view.tasks[0].group).toBe('running');

    dashboard.broadcastSessionUpdate();
    const another = test.project(OTHER);
    test.vault.setShare(another.id, 'owner');
    await write(await signIn(OTHER), 'PATCH', `/api/projects/${another.id}`, { rev: 1, patch: { goal: 'Other' } });
    await beat(1_300);
    expect(page.messages).toHaveLength(4);
    expect(page.closed()).toBeUndefined();
  }, 20_000);

  it('many changes at once make one message a second, and the last one is the latest', async () => {
    const owner = await signIn(OWNER);
    const page = await open(owner);
    await until(() => expect(page.messages).toHaveLength(1));
    const started = Date.now();
    let rev = 1;
    while (Date.now() - started < 1_500) {
      await write(owner, 'PATCH', base, { rev, patch: { goal: `Goal ${rev}` } });
      rev += 1;
      await beat(50);
    }
    await until(() => expect(last(page)?.view.project.rev).toBe(rev));
    const sent = page.messages.slice(1).map(({ at }) => at);
    expect(sent.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < sent.length; i++) expect(sent[i] - sent[i - 1]).toBeGreaterThan(900);
  }, 20_000);

  it('deleted: told it is gone, and closed; the list goes on without it', async () => {
    const owner = await signIn(OWNER);
    const page = await open(owner);
    const list = await open(owner, '');
    await until(() => expect(page.messages.length + list.messages.length).toBe(2));
    await write(owner, 'DELETE', base, { name: 'Release notes' });
    await until(() => expect(page.closed()).toEqual({ code: 1008, reason: 'gone' }));
    expect(last(page)).toMatchObject({ type: 'gone' });
    await until(() => expect(last(list)?.view).toEqual({ projects: [], canCreate: true }));
    expect(list.closed()).toBeUndefined();
  }, 20_000);

  it('with projects turned off both are gone at the next change', async () => {
    const owner = await signIn(OWNER);
    const page = await open(owner);
    const list = await open(owner, '');
    await until(() => expect(page.messages.length + list.messages.length).toBe(2));
    settings.setUserProjects(OWNER, false);
    dashboard.broadcastSessionUpdate();
    for (const { messages, closed } of [page, list]) {
      await until(() => expect(closed()).toEqual({ code: 1008, reason: 'gone' }));
      expect(messages[messages.length - 1]).toMatchObject({ type: 'gone' });
    }
  }, 20_000);

  it('each viewer hears what they may see of it, and of a change that is for them', async () => {
    const other = await open(await signIn(OTHER));
    await until(() => expect(other.messages).toHaveLength(1));
    expect(other.messages[0].view.can).toMatchObject({ own: false, inside: false });
    expect(other.messages[0].view.project).not.toHaveProperty('instructions');
    // Its instructions are not theirs to read, so the change of them is no news either.
    const owner = await signIn(OWNER);
    await write(owner, 'POST', `${base}/memory`, { kind: 'fact', title: 'The API is versioned', body: '' });
    await beat(1_300);
    expect(other.messages).toHaveLength(1);
    await write(owner, 'POST', `${base}/people`, { userId: OTHER });
    await until(() => expect(last(other)?.view.can).toMatchObject({ inside: true, instruct: true }));
    expect(last(other)?.view.memoryRev).toBe(1);
  }, 20_000);

  it('kept to its owner while others look at it: what an unknown project gives', async () => {
    const unknown = await open(await signIn(OWNER), '?id=p-0123456789abcdef');
    await until(() => expect(unknown.closed()).toEqual({ code: 1008, reason: 'gone' }));
    const [other, admin] = [await open(await signIn(OTHER)), await open(await signIn(ADMIN))];
    await until(() => expect([other, admin].map(({ messages }) => messages.length)).toEqual([1, 1]));
    await write(await signIn(OWNER), 'POST', `${base}/share`, { share: 'owner' });
    await until(() => expect(other.closed()).toEqual(unknown.closed()));
    expect(last(other)).toMatchObject({ type: 'gone' });
    expect(admin.closed()).toBeUndefined();
    const again = await open(await signIn(OTHER));
    await until(() => expect(again.closed()).toEqual(unknown.closed()));
    expect(again.messages.map(({ type, view }) => ({ type, view }))).toEqual([{ type: 'gone', view: undefined }]);
  }, 20_000);

  it('a viewer token names nobody, and another site’s page is not ours: refused without a word', async () => {
    const viewer = await open({ authorization: 'Bearer test-token' });
    const foreign = await open({ ...(await signIn(OWNER)), origin: 'https://evil.example' });
    for (const page of [viewer, foreign]) {
      await until(() => expect(page.closed()).toEqual({ code: 1008, reason: 'refused' }));
      expect(page.messages).toEqual([]);
    }
    await expect(open({})).rejects.toThrow();
  });

  it('closed when the sign-in ends, with the code the page signs in again on', async () => {
    mockConfig.oauth.jwtExpiresIn = 3;
    const page = await open(await signIn(OWNER));
    await until(() => expect(page.messages).toHaveLength(1));
    await until(() => expect(page.closed()).toEqual({ code: 4401, reason: 'Sign-in expired' }));
  }, 20_000);

  it('a memory file that cannot be read does not end the page: its view says so', async () => {
    vi.spyOn(test.vault, 'memory').mockImplementation(() => {
      throw new Error('broken');
    });
    const page = await open(await signIn(OWNER));
    await until(() => expect(page.messages).toHaveLength(1));
    expect(page.messages[0]).toMatchObject({ type: 'view', view: { memoryRev: null } });
  });
});
