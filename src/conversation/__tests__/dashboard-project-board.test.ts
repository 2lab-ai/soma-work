/**
 * What the dashboard's server says about projects: which project a card belongs to, and which cards could go into one.
 * Only the card's owner is told, while they have projects on, over HTTP and over the socket alike. Also what the
 * project pages take from the dashboard: a live card and its column, and word of every change of the board.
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
const archive = vi.hoisted(() => ({ recent: [] as Array<Record<string, unknown>> }));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => archive.recent, load: () => null }),
}));

const OWNER = 'U0OWNER1';
const SECOND = 'U0OWNER2';
const OTHER = 'U0OTHER1';
const ADMIN = 'U0ADMIN1';
const TOKEN = { Authorization: 'Bearer test-token' };

type Card = Record<string, any>;

describe('projects on the dashboard — what the server says', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let settings: typeof import('../../user-settings-store')['userSettingsStore'];
  let test: import('../../test-utils/project-vault').TestVault;
  let sessions: Map<string, any>;
  let project: import('../../projects/vault').Project;
  const sockets: any[] = [];
  const env = { ...process.env };

  /** A live card in a public channel, so that everyone gets the card itself. */
  function live(id: string, change: Record<string, unknown> = {}) {
    const key = `C0WORK-${id}.000`;
    sessions.set(key, {
      sessionId: `sid-${id}`,
      conversationId: id,
      taskId: `task-${id}`,
      title: `Task ${id}`,
      ownerId: OWNER,
      ownerName: 'Owner',
      workflow: 'default',
      model: 'claude-opus-4-6',
      channelId: 'C0WORK',
      threadTs: `${id}.000`,
      activityState: 'idle',
      state: 'MAIN',
      lastActivity: new Date(),
      ...change,
    });
    return key;
  }

  beforeAll(async () => {
    await import('../web-server');
    await import('../dashboard');
  }, 300_000);

  beforeEach(async () => {
    vi.resetModules();
    process.env.ADMIN_USERS = ADMIN;
    (await import('../../admin-utils')).resetAdminUsersCache();
    archive.recent = [];
    settings = (await import('../../user-settings-store')).userSettingsStore;
    test = (await import('../../test-utils/project-vault')).openTestVault();
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    (await import('../../channel-registry')).upsertChannel({ id: 'C0WORK', name: 'work', isPrivate: false } as never);
    for (const user of [OWNER, SECOND, OTHER, ADMIN]) settings.setUserProjects(user, true);
    project = test.project(OWNER, { name: 'Checkout page' });
    sessions = new Map();
    dashboard.setDashboardSessionAccessor(() => sessions);
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await web.stopWebServer();
    test.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  async function signIn(slackUserId: string): Promise<{ cookie: string }> {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@example.com`, name: slackUserId });
    const sso = await web.injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    return { cookie: String(sso.headers['set-cookie']).split(';')[0] };
  }
  async function get(url: string, headers: Record<string, string>) {
    const res = await web.injectWebServer({ method: 'GET', url, headers });
    expect(res.statusCode).toBe(200);
    return { raw: res.body, body: JSON.parse(res.body) };
  }
  const cardsOf = (board: Record<string, Card[]>) =>
    Object.fromEntries(
      Object.values(board)
        .flat()
        .flatMap((card) => [card, ...(card.epic?.children ?? [])])
        .map((card) => [card.conversationId, card]),
    );
  async function boardOf(headers: Record<string, string>) {
    const { raw, body } = await get('/api/dashboard/sessions', headers);
    return { raw, cards: cardsOf(body.board) };
  }

  describe('/auth/me', () => {
    it('says projects: true to the person who turned them on, and has no such field for anyone else', async () => {
      settings.setUserProjects(OTHER, false);
      expect((await get('/auth/me', await signIn(OWNER))).body.projects).toBe(true);
      expect(Object.keys((await get('/auth/me', await signIn(OTHER))).body)).toEqual(['user', 'isAdmin', 'csrfToken']);
      settings.setUserProjects(OWNER, false);
      expect((await get('/auth/me', await signIn(OWNER))).body).not.toHaveProperty('projects');
      const token = { cookie: `soma_dash_token=${encodeURIComponent('bearer:test-token')}` };
      expect((await get('/auth/me', token)).body).toMatchObject({ user: null, isAdmin: true });
      expect((await get('/auth/me', token)).body).not.toHaveProperty('projects');
    });
  });

  describe('the board', () => {
    beforeEach(() => {
      live('100');
      live('200');
      test.join(project, 'task-100');
    });

    it('its owner’s card names the project; one in none says null', async () => {
      const { cards } = await boardOf(await signIn(OWNER));
      expect(cards['100'].project).toEqual({ id: project.id, name: 'Checkout page' });
      expect(cards['200'].project).toBeNull();
    });

    it('nobody else is told, projects of their own or not: another person, an admin, the viewer token', async () => {
      for (const headers of [await signIn(OTHER), await signIn(ADMIN), TOKEN]) {
        const { raw, cards } = await boardOf(headers);
        expect(Object.keys(cards)).toEqual(expect.arrayContaining(['100', '200']));
        expect(cards['100']).not.toHaveProperty('project');
        expect(cards['200']).not.toHaveProperty('project');
        expect(raw).not.toContain('Checkout page');
        expect(raw).not.toContain(project.id);
      }
    });

    it('with projects off the owner’s cards have no such field either', async () => {
      settings.setUserProjects(OWNER, false);
      const { raw, cards } = await boardOf(await signIn(OWNER));
      expect(cards['100']).not.toHaveProperty('project');
      expect(cards['200']).not.toHaveProperty('project');
      expect(raw).not.toContain('Checkout page');
    });

    it('a task no project takes is not offered one: an epic, its child, an incident, a node card, one with no task id', async () => {
      live('300', { kind: 'epic', epic: { state: 'running' } });
      live('310', { parentTaskId: 'task-300' });
      live('320', { incidentRequest: { incidentId: 'inc-1' } });
      live('330', { nodePlacement: { nodeId: 'node-1', workDir: 'x' } });
      live('340', { taskId: undefined });
      const { cards } = await boardOf(await signIn(OWNER));
      for (const id of ['300', '310', '320', '330', '340']) {
        expect(cards[id], id).toBeDefined();
        expect(cards[id], id).not.toHaveProperty('project');
      }
    });

    it('when a task’s project cannot be told, the card names none and is not offered one', async () => {
      test.breakVault();
      const { cards } = await boardOf(await signIn(OWNER));
      expect(cards['200']).not.toHaveProperty('project');
      expect(cards['100']).not.toHaveProperty('project');
    });

    it('a finished task in the archive still names its project, to its owner alone', async () => {
      archive.recent = [
        {
          sessionKey: 'C0WORK-400.000',
          archivedAt: Date.now(),
          conversationId: '400',
          sessionId: 'sid-400',
          taskId: 'task-400',
          title: 'Task 400',
          ownerId: OWNER,
          channelId: 'C0WORK',
          threadTs: '400.000',
          lastActivity: new Date().toISOString(),
        },
        {
          sessionKey: 'C0WORK-500.000',
          archivedAt: Date.now(),
          conversationId: '500',
          sessionId: 'sid-500',
          taskId: 'task-500',
          title: 'Task 500',
          ownerId: OWNER,
          channelId: 'C0WORK',
          threadTs: '500.000',
          lastActivity: new Date().toISOString(),
        },
      ];
      test.join(project, 'task-400', { sessionKey: 'C0WORK-400.000' });
      const mine = (await boardOf(await signIn(OWNER))).cards;
      expect(mine['400'].project).toEqual({ id: project.id, name: 'Checkout page' });
      expect(mine['500']).not.toHaveProperty('project'); // put into a project only while it lives
      const theirs = await boardOf(await signIn(OTHER));
      expect(theirs.cards['400']).toBeDefined();
      expect(theirs.raw).not.toContain('Checkout page');
    });
  });

  describe('the socket', () => {
    async function connect(headers: Record<string, string>) {
      const messages: Card[] = [];
      const ws = await web.injectWebServerWS('/ws/dashboard', { headers }, (socket: any) => {
        socket.on('message', (data: any) => messages.push(JSON.parse(data.toString())));
      });
      sockets.push(ws);
      const updates = () => messages.filter((m) => m.type === 'session_update');
      await vi.waitFor(() => expect(updates().length).toBeGreaterThan(0));
      return { messages, updates };
    }
    type Client = Awaited<ReturnType<typeof connect>>;
    /** One socket keeps order: what was sent before the next whole board is there when that is. */
    async function pushed(clients: Client[]) {
      const had = clients.map((c) => c.updates().length);
      dashboard.broadcastSessionUpdate();
      await vi.waitFor(() => clients.forEach((c, i) => expect(c.updates().length).toBeGreaterThan(had[i])));
      return clients.map((c) => cardsOf(c.updates().slice(-1)[0].board));
    }

    it('each owner’s board carries their own projects and nobody else’s', async () => {
      live('100');
      live('600', { ownerId: SECOND, ownerName: 'Second' });
      test.join(project, 'task-100');
      const theirs = test.project(SECOND, { name: 'Billing' });
      test.join(theirs, 'task-600', { sessionKey: 'C0WORK-600.000' });
      const clients = [];
      for (const user of [OWNER, SECOND, OTHER, ADMIN]) clients.push(await connect(await signIn(user)));
      const [owner, second, other, admin] = await pushed(clients);
      expect(owner['100'].project).toEqual({ id: project.id, name: 'Checkout page' });
      expect(owner['600']).not.toHaveProperty('project');
      expect(second['600'].project).toEqual({ id: theirs.id, name: 'Billing' });
      expect(second['100']).not.toHaveProperty('project');
      for (const cards of [other, admin]) {
        expect(cards['100']).not.toHaveProperty('project');
        expect(cards['600']).not.toHaveProperty('project');
      }
      for (const client of clients.slice(2)) {
        expect(JSON.stringify(client.messages)).not.toMatch(/Checkout page|Billing/);
      }
    });

    it('put into a project, renamed: the open board hears it as the card’s changed field, and only the owner’s', async () => {
      const key = live('100');
      const owner = await connect(await signIn(OWNER));
      const other = await connect(await signIn(OTHER));
      const pushes = (c: Client) => c.messages.filter((m) => m.type === 'sessionUpdated' || m.type === 'sessionPatch');

      dashboard.broadcastSingleSessionUpdate(key);
      await vi.waitFor(() => expect(pushes(owner)).toHaveLength(1));
      expect(pushes(owner)[0].session.project).toBeNull();

      test.join(project, 'task-100');
      dashboard.broadcastSingleSessionUpdate(key);
      await vi.waitFor(() => expect(pushes(owner)).toHaveLength(2));
      expect(pushes(owner)[1]).toMatchObject({
        type: 'sessionPatch',
        set: { project: { id: project.id, name: 'Checkout page' } },
      });

      const renamed = test.vault.update(project.id, project.rev, { name: 'Checkout in one step' });
      expect(renamed.ok).toBe(true);
      dashboard.broadcastSingleSessionUpdate(key);
      await vi.waitFor(() => expect(pushes(owner)).toHaveLength(3));
      expect(pushes(owner)[2].set.project.name).toBe('Checkout in one step');

      await pushed([owner, other]);
      expect(pushes(other)).toHaveLength(1); // the whole card once; the rest changed nothing they may see
      expect(JSON.stringify(other.messages)).not.toContain('"project"');
    });
  });

  describe('for the project pages', () => {
    it('liveCardOf: the card and the column the board puts it in; nothing for a task that ended or is not known', () => {
      const cases: Array<[id: string, column: string, change: Record<string, unknown>]> = [
        ['100', 'idle', {}],
        ['110', 'working', { activityState: 'working' }],
        ['120', 'waiting', { activityState: 'waiting', pendingQuestion: { question: 'Which one?' } }],
      ];
      test.join(project, 'task-100');
      for (const [id, column, change] of cases) {
        const key = live(id, change);
        const found = dashboard.liveCardOf(key);
        expect(found?.column, id).toBe(column);
        expect(found?.session, id).toBe(sessions.get(key));
        expect(found?.card.title, id).toBe(`Task ${id}`);
      }
      expect(dashboard.liveCardOf('C0WORK-100.000')?.card.project).toEqual({ id: project.id, name: 'Checkout page' });
      expect(dashboard.liveCardOf(live('130', { terminated: true }))).toBeUndefined();
      expect(dashboard.liveCardOf('C0WORK-999.000')).toBeUndefined();
    });

    it('onBoardChange: told of every change with no socket open, until its way out; one that throws stops nobody', () => {
      const key = live('100');
      const bad = dashboard.onBoardChange(() => {
        throw new Error('broken listener');
      });
      const heard = vi.fn();
      const leave = dashboard.onBoardChange(heard);
      dashboard.broadcastSessionUpdate();
      dashboard.broadcastSingleSessionUpdate(key);
      expect(heard).toHaveBeenCalledTimes(2);
      leave();
      dashboard.broadcastSessionUpdate();
      expect(heard).toHaveBeenCalledTimes(2);
      bad();
    });

    it('the new-task form: a public channel is marked for a person with projects on, for nobody else', async () => {
      const channels = [
        { id: 'C0WORK', name: 'work' },
        { id: 'C0SECRET', name: 'secret' },
      ];
      dashboard.setDashboardNewTaskProvider({
        context: async () => ({
          models: [],
          efforts: [],
          channels,
          defaultModel: 'opus',
          defaultEffort: 'high',
          defaultChannelId: '',
        }),
        start: vi.fn(),
      } as never);
      const asked = async (user: string) =>
        (await get('/api/dashboard/new-task/context', await signIn(user))).body.context.channels;
      expect(await asked(OWNER)).toEqual([{ id: 'C0WORK', name: 'work', public: true }, channels[1]]);
      settings.setUserProjects(OWNER, false);
      expect(await asked(OWNER)).toEqual(channels);
    });
  });

  it('someone else’s instruction held for the owner of a project’s task: an admin may turn it away, not let it in', async () => {
    const key = live('100');
    test.join(project, 'task-100');
    const answer = vi.fn(({ decision }: { decision: string }) => ({ ok: true, decision }));
    dashboard.setDashboardInstructionApprovals({
      get: () => ({ sessionKey: key }),
      answer,
      allows: () => true,
      listFor: () => [],
    } as never);
    const cookie = await signIn(ADMIN);
    const me = (await get('/auth/me', cookie)).body;
    const say = async (decision: string) =>
      (
        await web.injectWebServer({
          method: 'POST',
          url: `/api/dashboard/session/${encodeURIComponent(key)}/instruction-approval`,
          headers: { ...cookie, 'x-csrf-token': me.csrfToken, 'x-admin-mode': 'on' },
          payload: { requestId: 'iap_1', decision },
        })
      ).statusCode;
    for (const decision of ['approve', 'approve_session', 'approve_always']) expect(await say(decision)).toBe(403);
    expect(answer).not.toHaveBeenCalled();
    expect(await say('deny')).toBe(200);
    expect(answer).toHaveBeenCalledTimes(1);
  });
});
