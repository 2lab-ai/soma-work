/**
 * A task of a project as its page reads it (`GET /api/projects/:id/tasks/:task`), through the dashboard's own server and
 * sign-in: who may read it, what was said in it page by page, what it waits for, and what its reader is told through the
 * socket. The conversation is given by the test; the vault, the routes and the socket are the real ones.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationTurn } from '../types';

const mockConfig = {
  conversation: { summaryModel: 'm', viewerHost: '127.0.0.1', viewerPort: 0, viewerUrl: '', viewerToken: 'test-token' },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: 'test-jwt-secret',
    jwtExpiresIn: 604800,
  },
};
const talks = vi.hoisted(() => ({ of: new Map<string, unknown[]>() }));

vi.mock('../../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config')>()),
  config: mockConfig,
}));
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: async (id: string) => (talks.of.has(id) ? { id, turns: talks.of.get(id) } : null),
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
const HOST = 'agents.example';
const KEY = 'C0WORK-100.000';

describe('a task of a project, read beside its chat', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let lifecycle: typeof import('../../projects/lifecycle');
  let test: import('../../test-utils/project-vault').TestVault;
  let project: import('../../projects/vault').Project;
  let session: Record<string, unknown> | undefined;
  let turns: ConversationTurn[];
  let sockets: Array<{ terminate(): void }> = [];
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
    for (const user of [OWNER, OTHER, ADMIN]) settings.setUserProjects(user, true);
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    test.join(project, 'task_1', { sessionKey: KEY, conversationId: 'conv-1' });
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
      conversationId: 'conv-1',
      state: 'MAIN',
      activityState: 'idle',
      title: 'Write the release notes',
      lastActivity: new Date(1_790_000_000_000),
    };
    turns = [];
    talks.of = new Map([['conv-1', turns]]);
    dashboard.setDashboardSessionAccessor(() => new Map(session ? [[KEY, session]] : []) as never);
    lifecycle.setTaskSessions({ keyOf: (id) => (session?.taskId === id ? KEY : undefined), halt: () => undefined });
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    sockets = [];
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
    return { cookie: String(sso.headers['set-cookie']).split(';')[0] };
  }
  async function read(under = 'task_1', who = OWNER, of = project.id) {
    const url = `/api/projects/${of}/tasks/${under}`;
    const answer = await inject({ method: 'GET', url, headers: await signIn(who) });
    return { status: answer.statusCode, raw: answer.body, body: JSON.parse(answer.body) };
  }
  const say = (id: string, more: Partial<ConversationTurn> = {}) =>
    void turns.push({ id, role: 'assistant', timestamp: 1, rawContent: `Answer ${id}`, ...more });
  const ask = (id: string, more: Partial<ConversationTurn> = {}) =>
    say(id, { role: 'user', userId: OWNER, userName: 'Kim', rawContent: `Words ${id}`, ...more });
  const ids = (body: { posts: { id: string }[] }) => body.posts.map(({ id }) => id);

  it('what was said, whole: the person’s words apart from what the project added, and the bot’s own turns as a line', async () => {
    const { orderText } = await import('../../projects/chat/words');
    ask('a', { rawContent: orderText('Fix it\n\n---\nboth', 'Only the page.'), clientRef: 'o-1' });
    say('b', { rawContent: 'Done.\n\nTwo files.' });
    ask('c', { rawContent: '# Go on\nwith the goal', origin: { by: 'system' }, userId: undefined });
    say('d', { rewoundAt: 5 });
    say('e', { executiveSummary: true });
    const { status, body } = await read();
    expect(status).toBe(200);
    expect(body).toMatchObject({ taskId: 'task_1', sessionKey: KEY, more: false, whole: true, stops: true });
    expect(body.posts).toEqual([
      expect.objectContaining({
        id: 'a',
        by: 'person',
        mine: true,
        fromChat: true,
        text: 'Fix it\n\n---\nboth',
        added: 'Only the page.',
        ref: 'o-1',
      }),
      expect.objectContaining({ id: 'b', by: 'task', text: 'Done.\n\nTwo files.' }),
      expect.objectContaining({ id: 'c', by: 'host', text: 'Go on' }),
    ]);
  });

  it('the newest page; the ones before one; what is new since one, or the newest page when that is not known', async () => {
    for (let n = 0; n < 50; n += 1) say(`t${n}`);
    const newest = (await read()).body;
    expect([ids(newest)[0], newest.posts.length, newest.more]).toEqual(['t30', 20, true]);
    const older = (await read('task_1?before=t30')).body;
    expect([ids(older)[0], ids(older).pop(), older.more]).toEqual(['t10', 't29', true]);
    expect(ids((await read('task_1?before=t10')).body)).toHaveLength(10);
    expect((await read('task_1?before=gone')).body).toMatchObject({ posts: [], more: false });
    const since = (await read('task_1?from=t48')).body;
    expect([ids(since), since.whole]).toEqual([['t48', 't49'], false]);
    expect((await read('task_1?from=gone')).body).toMatchObject({ whole: true });
    for (let n = 50; n < 120; n += 1) say(`t${n}`);
    const away = (await read('task_1?from=t48')).body;
    expect([away.whole, away.posts.length]).toEqual([true, 20]);
  });

  it('is for whoever sees the project and the task; for the others it is no task', async () => {
    say('a', { rawContent: 'Behind a door' });
    expect((await read('task_1', OTHER)).status).toBe(200);
    const none = await read('task_none');
    expect(none.status).toBe(404);
    const elsewhere = test.project(OWNER, { name: 'Billing' });
    expect(await read('task_1', OWNER, elsewhere.id)).toEqual(none);
    test.vault.record('task_1', { channelId: 'C0SECRET' });
    expect(await read('task_1', OTHER)).toEqual(none);
    for (const who of [OWNER, ADMIN]) expect((await read('task_1', who)).status, who).toBe(200);
    test.vault.record('task_1', { channelId: 'C0WORK' });
    test.vault.setShare(project.id, 'owner');
    expect((await read('task_1', OTHER)).status).toBe(404);
    expect((await inject({ method: 'GET', url: `/api/projects/${project.id}/tasks/task_1` })).statusCode).toBe(401);
  });

  it('an answer that is being written is read as it grows by those who follow it, and says so to the others', async () => {
    Object.assign(session as object, { activityState: 'working' });
    say('a', { live: true, rawContent: 'Half an ans' });
    expect((await read()).body).toMatchObject({ working: true, posts: [{ live: true, text: 'Half an ans' }] });
    const other = (await read('task_1', OTHER)).body;
    expect(other).toMatchObject({ working: true, posts: [{ live: true, text: '' }] });
    expect(other.stops).toBeUndefined();
    // Left by a bot that stopped in the middle of it: no turn runs, and what is there is all there is.
    Object.assign(session as object, { activityState: 'idle' });
    const [left] = (await read('task_1', OTHER)).body.posts;
    expect([left.text, left.live]).toEqual(['Half an ans', undefined]);
  });

  it('what it waits for: a question with its choices, a plan on its card, nothing while it works', async () => {
    const question = { type: 'user_choice', question: 'Which?', choices: [{ id: '1', label: 'Both' }] };
    Object.assign(session as object, {
      activityState: 'waiting',
      actionPanel: { channelId: 'C0WORK', userId: OWNER, waitingForChoice: true, pendingQuestion: question },
    });
    expect((await read()).body.ask).toMatchObject({ kind: 'question', question: { question: 'Which?' } });
    Object.assign(session as object, {
      activityState: 'idle',
      actionPanel: undefined,
      taskPlan: { state: 'awaiting', revision: 1, updatedAt: 1 },
    });
    expect((await read()).body.ask).toEqual({ kind: 'card', what: 'plan' });
    Object.assign(session as object, { activityState: 'working' });
    expect((await read()).body.ask).toBeUndefined();
  });

  it('a closed one: its conversation from the record, and no session to send to', async () => {
    say('a');
    session = undefined;
    const { body } = await read();
    expect([ids(body), body.sessionKey, body.stops, body.working]).toEqual([['a'], undefined, undefined, undefined]);
  });

  it('the page that names it is told of something new in it, and of a change of how it stands; no other page is', async () => {
    const told = async (task?: string) => {
      const messages: { type: string; task?: string }[] = [];
      const socket = await web.injectWebServerWS(
        `/ws/projects?id=${project.id}`,
        { headers: { host: HOST, origin: `https://${HOST}`, ...(await signIn(OWNER)) } },
        (ws) => ws.on('message', (data) => messages.push(JSON.parse(String(data)))),
      );
      sockets.push(socket);
      if (task) socket.send(JSON.stringify({ type: 'task', task }));
      return { socket, news: () => messages.filter(({ type }) => type === 'task') };
    };
    const [reads, readsOther, readsNone] = [await told('task_1'), await told('task_2'), await told()];
    const until = (check: () => void) => vi.waitFor(check, { timeout: 4_000, interval: 20 });
    await new Promise((done) => setTimeout(done, 100));
    say('a');
    dashboard.broadcastConversationUpdate('conv-other', turns[0]);
    dashboard.broadcastConversationUpdate('conv-1', turns[0]);
    await until(() => expect(reads.news()).toEqual([{ type: 'task', task: 'task_1' }]));
    Object.assign(session as object, { activityState: 'working' });
    dashboard.broadcastSessionUpdate();
    await until(() => expect(reads.news()).toHaveLength(2));
    // The task is left: nothing more is said of it.
    reads.socket.send(JSON.stringify({ type: 'task', task: '' }));
    reads.socket.send('not json');
    await new Promise((done) => setTimeout(done, 400));
    dashboard.broadcastConversationUpdate('conv-1', turns[0]);
    await new Promise((done) => setTimeout(done, 100));
    expect([reads.news().length, readsOther.news().length, readsNone.news().length]).toEqual([2, 0, 0]);
  }, 20_000);
});
