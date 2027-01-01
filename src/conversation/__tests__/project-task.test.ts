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
const talks = vi.hoisted(() => ({ of: new Map<string, unknown[]>(), unreadable: false, at: {} as object }));
/** The permissions the task's turn waits for, the oldest first. */
const permissions = vi.hoisted(() => ({ list: [] as object[] }));

vi.mock('../../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config')>()),
  config: mockConfig,
}));
vi.mock('../recorder', async (importOriginal) => ({
  turnsOfSpan: (await importOriginal<typeof import('../recorder')>()).turnsOfSpan,
  isConversationUnreadable: () => talks.unreadable,
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: async (id: string) => (talks.of.has(id) ? { id, ...talks.at, turns: talks.of.get(id) } : null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../permission-prompts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permission-prompts')>()),
  pendingPermissionsFor: () => permissions.list,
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
    talks.unreadable = false;
    talks.at = { channelId: 'C0WORK', ownerId: OWNER };
    permissions.list = [];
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

  it('a turn the host started on unfinished work is its number and the reason, not its English header', async () => {
    const { followUpTurnText } = await import('../../slack/follow-up-continue');
    const rawContent = followUpTurnText({ reason: 'PR #1 open — <review> pending\nCI red', run: 2, same: 0 });
    ask('h', { rawContent, origin: { by: 'system' }, userId: undefined });
    const { body } = await read();
    expect(body.posts).toEqual([
      expect.objectContaining({ id: 'h', by: 'host', run: 2, text: 'PR #1 open — <review> pending' }),
    ]);
  });

  it('what was said, whole: the person’s words apart from what the project added, and the bot’s own turns as a line', async () => {
    const { orderText } = await import('../../projects/chat/words');
    ask('a', { rawContent: orderText('Fix it\n\n---\nboth', 'Only the page.', 'ko'), clientRef: 'o-1' });
    say('b', { rawContent: 'Done.\n\nTwo files.' });
    const approval = { quote: 'Merge it', at: 1, asOf: 'u-1', merge: ['https://github.com/example/shop/pull/12'] };
    ask('y', { rawContent: orderText('Merge it', undefined, 'en', approval), clientRef: 'o-2' });
    // A request that a person copied into the task is what they wrote there.
    ask('p', { rawContent: `${orderText('Old', 'x', 'en')}\nDoes this still apply?`, clientRef: 'pj-1' });
    ask('c', { rawContent: '# Go on\nwith the goal', origin: { by: 'system' }, userId: undefined });
    say('d', { rewoundAt: 5 });
    say('e', { executiveSummary: true });
    ask('f', { compact: { trigger: 'manual' } as never, clientRef: 'pj-9' });
    ask('g', { compact: { trigger: 'manual' } as never, clientRef: 'pj-8', userId: OTHER });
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
      expect.objectContaining({ id: 'y', text: 'Merge it', approved: expect.stringContaining('/pull/12') }),
      expect.objectContaining({ id: 'p', text: expect.stringMatching(/^\[From the project chat\][\s\S]*apply\?$/) }),
      expect.objectContaining({ id: 'c', by: 'host', text: 'Go on' }),
      expect.objectContaining({ id: 'f', by: 'host', compact: 'stopped', ref: 'pj-9' }),
      expect.not.objectContaining({ ref: 'pj-8' }),
    ]);
    Object.assign(session as object, { activityState: 'working' });
    const again = (await read()).body.posts;
    expect(again.pop()).toMatchObject({ compact: 'running' });
    expect(again[0]).not.toHaveProperty('approved');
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

  it('a conversation that is another’s private one is no part of the task, whatever the thread’s record says', async () => {
    say('a', { rawContent: 'Behind a door' });
    talks.at = { channelId: 'C0SECRET', ownerId: OTHER };
    expect((await read()).status).toBe(404);
    expect((await read('task_1', ADMIN)).status).toBe(200);
  });

  it('a file that has no turns in it is not a conversation without any', async () => {
    talks.of = new Map([['conv-1', undefined]]) as never;
    expect((await read()).status).toBe(500);
  });

  it('an answer that is being written is read as it grows by those who follow it, and says so to the others', async () => {
    Object.assign(session as object, { activityState: 'working' });
    say('a', { live: true, rawContent: 'Half an ans' });
    expect((await read()).body).toMatchObject({ working: true, posts: [{ live: true, text: 'Half an ans' }] });
    const other = (await read('task_1', OTHER)).body;
    expect(other).toMatchObject({ working: true, posts: [{ live: true, text: '' }] });
    expect(other.stops).toBeUndefined();
    // Its card is out of sight, or at rest already, while it is still being written.
    for (const now of [{ trashed: true }, { trashed: undefined, activityState: 'idle' }]) {
      Object.assign(session as object, now);
      expect((await read('task_1', OTHER)).body.posts).toEqual([expect.objectContaining({ live: true, text: '' })]);
    }
    delete turns[0].live;
    expect((await read('task_1', OTHER)).body.posts[0]).toMatchObject({ text: 'Half an ans' });
  });

  it('a turn that waits for a permission still runs: its words are for those who follow it, and it can be stopped', async () => {
    const prompt = (approvalId: string, requesterId: string, more = {}) => ({
      approvalId,
      requesterId,
      toolName: 'Bash',
      createdAt: 1,
      ...more,
    });
    Object.assign(session as object, { activityState: 'working' });
    say('a', { live: true, rawContent: 'I am about to' });
    permissions.list = [prompt('approval_1', ADMIN), prompt('approval_2', OWNER, { aiRecommendation: 'deny' })];
    const { body } = await read();
    expect(body).toMatchObject({ working: true, stops: true, posts: [{ live: true, text: 'I am about to' }] });
    // The viewer's own, though another one is older.
    expect(body.ask).toMatchObject({ approvalId: 'approval_2', mine: true, advice: 'deny', others: 1 });
    const other = (await read('task_1', OTHER)).body;
    expect([other.posts[0].text, other.ask.approvalId, other.ask.mine]).toEqual(['', 'approval_1', undefined]);
  });

  it('a rollback whose marks were not saved is out too, and a page that had more gets the newest page anew', async () => {
    ask('a', { timestamp: 10 });
    say('b', { timestamp: 20 });
    ask('c', { timestamp: 30 });
    say('d', { timestamp: 40 });
    expect((await read('task_1?from=b&out=0')).body).toMatchObject({ whole: false, out: 0 });
    Object.assign(session as object, { contextRewinds: [{ from: 20, to: 45, label: 'to b', at: 50 }] });
    ask('e', { timestamp: 60 });
    const { body } = await read('task_1?from=b&out=0');
    expect([ids(body), body.whole, body.out]).toEqual([['a', 'b', 'e'], true, 2]);
    expect((await read('task_1?from=b&out=2')).body).toMatchObject({ whole: false });
    // Asked for, and it runs with the next turn: out already, as on the dashboard.
    Object.assign(session as object, { pendingRewind: { keptUntil: 10, requestedAt: 70, label: 'to a' } });
    expect(ids((await read()).body)).toEqual(['a']);
  });

  it('a conversation that is there and cannot be read is no empty one', async () => {
    talks.of.clear();
    expect((await read()).body.posts).toEqual([]);
    talks.unreadable = true;
    expect(await read()).toMatchObject({ status: 500, body: { error: expect.stringContaining('읽을 수 없습니다') } });
  });

  it('its live session, and a record that lost where it is, are asked who may read it too', async () => {
    say('a', { rawContent: 'Behind a door' });
    Object.assign(session as object, { channelId: 'C0SECRET' });
    expect((await read('task_1', OTHER)).status).toBe(404);
    Object.assign(session as object, { channelId: 'C0WORK' });
    test.vault.record('task_1', { channelId: '' });
    for (const live of [session, undefined]) {
      session = live;
      expect((await read('task_1', OTHER)).status).toBe(404);
      expect((await read()).status).toBe(200);
    }
  });

  it('the next steps come from the bot’s own summary too, under the answer that is shown', async () => {
    ask('a');
    say('b');
    say('c', {
      executiveSummary: true,
      rawContent: '## Next Actions\n\nMerge it (recommended)\n```\nMerge the PR\n```',
    });
    const steps = async () =>
      (await read()).body.posts.map((post: { next?: { command: string }[] }) => post.next?.[0].command);
    expect(await steps()).toEqual([undefined, 'Merge the PR']);
    ask('d');
    say('e');
    expect(await steps()).toEqual([undefined, undefined, undefined, undefined]);
    // Nor is an older answer's offer that of a later one, though nobody spoke between them.
    turns.splice(1, 1, { ...turns[1], rawContent: turns[2].rawContent });
    turns.splice(2, 2);
    expect(await steps()).toEqual([undefined, undefined, undefined]);
  });

  it('what waits in it keeps how it stands, and what was sent to its owner’s word what became of it', async () => {
    const item = (id: string, state: string) => ({ id, state, message: { text: id, dashboardClientRef: id } });
    dashboard.setDashboardFollowupHandler({
      view: () => ({ items: [item('w-1', 'queued'), item('w-2', 'paused')], turnEpoch: 1 }),
    } as never);
    dashboard.setDashboardInstructionApprovals({
      pendingFor: () => [],
      sendsOf: (key: string, who: string) => (key === KEY && who === OTHER ? [{ ref: 'pj-1', state: 'refused' }] : []),
    } as never);
    const { body } = await read('task_1', OTHER);
    expect(body.waiting).toEqual([
      { text: 'w-1', name: OWNER },
      { text: 'w-2', name: OWNER, state: 'paused' },
    ]);
    expect((await read()).body.waiting[0]).toEqual({ ref: 'w-1', text: 'w-1' });
    expect(body.held).toEqual([{ ref: 'pj-1', state: 'refused' }]);
    expect((await read()).body.held).toBeUndefined();
    dashboard.setDashboardInstructionApprovals(null);
  });

  describe('what a page sends to it', () => {
    let taken: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      taken = vi.fn(async () => {});
      dashboard.setDashboardCommandHandler(taken as never);
    });
    const post = async (action: string, payload: object) => {
      const { cookie } = await signIn(OWNER);
      const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
      const url = `/api/dashboard/session/${KEY}/${action}`;
      const headers = { cookie, 'x-csrf-token': me.csrfToken };
      return (await inject({ method: 'POST', url, headers, payload })).statusCode;
    };

    it('an answer is for the question that was read, a stop for the task that was shown', async () => {
      const question = { type: 'user_choice', question: 'Which?', choices: [{ id: '1', label: 'Both' }] };
      Object.assign(session as object, {
        activityState: 'waiting',
        actionPanel: { channelId: 'C0WORK', userId: OWNER, waitingForChoice: true, pendingQuestion: question },
      });
      const answered = vi.fn(async () => {});
      const stopped = vi.fn(async () => {});
      dashboard.setDashboardChoiceAnswerHandler(answered as never);
      dashboard.setDashboardStopHandler(stopped as never);
      const answer = { choiceId: '1', label: 'Both', question: 'Which?' };
      const { ask: shown } = (await read()).body;
      expect(await post('answer-choice', { ...answer, seen: shown.seen })).toBe(200);
      // The same words, asked again by the next turn, are another question.
      const panel = (session as { actionPanel: object }).actionPanel;
      Object.assign(panel, { questionTurnId: 'turn-2' });
      expect(await post('answer-choice', { ...answer, seen: shown.seen })).toBe(409);
      // So is a form of which a part was answered in Slack.
      Object.assign(panel, { questionTurnId: undefined, pendingChoice: { formIds: ['f2'] } });
      expect(await post('answer-choice', { ...answer, seen: shown.seen })).toBe(409);
      Object.assign(panel, { pendingChoice: undefined });
      question.choices.push({ id: '2', label: 'None' });
      expect(await post('answer-choice', { ...answer, seen: shown.seen })).toBe(409);
      expect(answered).toHaveBeenCalledTimes(1);
      expect(await post('stop', { task: 'task_0' })).toBe(409);
      expect(await post('stop', { task: 'task_1' })).toBe(200);
      expect(stopped).toHaveBeenCalledTimes(1);
      // And for the turn that ran when it was pressed.
      const view = { items: [], turnEpoch: 7 };
      dashboard.setDashboardFollowupHandler({ view: () => view } as never);
      Object.assign(session as object, { activityState: 'working', actionPanel: undefined });
      expect((await read()).body).toMatchObject({ working: true, turn: 7 });
      view.turnEpoch = 8;
      expect(await post('stop', { task: 'task_1', turn: 7 })).toBe(409);
      expect(await post('stop', { task: 'task_1', turn: 8 })).toBe(200);
      expect(stopped).toHaveBeenCalledTimes(2);
      dashboard.setDashboardFollowupHandler(null);
    });

    let requests = 0;
    async function send(body: object) {
      requests += 1;
      const { cookie } = await signIn(OWNER);
      const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
      const answer = await inject({
        method: 'POST',
        url: `/api/dashboard/session/${KEY}/command`,
        headers: { cookie, 'x-csrf-token': me.csrfToken },
        payload: { message: 'Go on', requestId: `request-${requests}`, ...body },
      });
      return [answer.statusCode, JSON.parse(answer.body)];
    }

    it('is for that task: another one that took the thread since does not get it', async () => {
      expect(await send({ task: 'task_1' })).toEqual([200, { ok: true }]);
      expect(await send({ task: 'task_0' })).toEqual([409, { error: expect.stringContaining('다른 작업') }]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('is from who wrote it: someone who has signed in since does not send it', async () => {
      expect(await send({ by: OWNER })).toEqual([200, { ok: true }]);
      expect(await send({ by: OTHER })).toEqual([409, { error: expect.stringContaining('다른 계정') }]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('that nothing kept is said to be refused, not sent', async () => {
      const progress = await import('../instruction-progress');
      taken.mockImplementation(async () => progress.noteInstructionStage(KEY, 'pj-0011', 'refused'));
      expect(await send({ clientRef: 'pj-0011' })).toEqual([409, { error: expect.stringContaining('대기열') }]);
      // There is room again: the same number goes in.
      taken.mockImplementation(async () => progress.noteInstructionStage(KEY, 'pj-0011', 'followup'));
      expect(await send({ clientRef: 'pj-0011' })).toEqual([200, { ok: true }]);
    });

    it('that the task never had is not called sent', async () => {
      const progress = await import('../instruction-progress');
      taken.mockImplementation(async () => {
        progress.noteInstructionStage(KEY, 'pj-0012', 'starting', 1, 3);
        progress.noteInstructionRunEnded(KEY, 'pj-0012', 3);
      });
      expect(await send({ clientRef: 'pj-0012' })).toEqual([409, { error: expect.stringContaining('멈췄습니다') }]);
    });

    it('that a command took is answered in the thread: no turn comes, and nothing failed', async () => {
      const progress = await import('../instruction-progress');
      taken.mockImplementation(async () => {
        progress.noteInstructionStage(KEY, 'pj-0015', 'starting', 1, 3);
        progress.noteInstructionStage(KEY, 'pj-0015', 'answered');
        progress.noteInstructionRunEnded(KEY, 'pj-0015', 3);
      });
      expect(await send({ message: '/compact', clientRef: 'pj-0015' })).toEqual([200, { ok: true, answer: 'thread' }]);
      expect(await send({ message: '/compact', clientRef: 'pj-0015' })).toEqual([200, { ok: true, answer: 'thread' }]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('that a command took is known after a restart too, and what was taken out of the sender’s line', async () => {
      Object.assign(session as object, {
        answeredSends: [
          { ref: 'pj-0023', by: OWNER },
          { ref: 'pj-0024', by: OTHER },
        ],
      });
      expect(await send({ clientRef: 'pj-0023' })).toEqual([200, { ok: true, answer: 'thread' }]);
      expect(taken).not.toHaveBeenCalled();
      expect(await send({ clientRef: 'pj-0024' })).toEqual([200, { ok: true }]);
      const active = await import('../../user-task-queue/active');
      const waits = { message: { text: 'Go on', dashboardClientRef: 'pj-0025' } };
      active.setActiveUserTaskQueue({
        queue: {
          tookOut: (_key: string, ref: string) => ref === 'pj-0026',
          waitsAs: () => false,
          waitingFor: () => [waits],
          waitingEntryFor: () => undefined,
          usersWaiting: () => [],
        },
      } as never);
      expect((await send({ clientRef: 'pj-0026' }))[0]).toBe(409);
      expect((await read()).body.waiting).toEqual([{ ref: 'pj-0025', text: 'Go on', state: 'line' }]);
      active.setActiveUserTaskQueue(undefined);
    });

    it('that is refused says so, however much else is sent to the task meanwhile', async () => {
      const progress = await import('../instruction-progress');
      taken.mockImplementation(async () => {
        progress.noteInstructionStage(KEY, 'pj-0017', 'refused');
        for (let n = 0; n < 6; n += 1) progress.noteInstructionStage(KEY, `pj-00a${n}`, 'received');
      });
      expect((await send({ clientRef: 'pj-0017' }))[0]).toBe(409);
    });

    it('its number is its sender’s: on somebody else’s words it says nothing, and they do not see it', async () => {
      ask('a', { userId: OTHER, clientRef: 'pj-0019' });
      ask('b', { clientRef: 'pj-0020' });
      expect((await read()).body.posts.map(({ ref }: { ref?: string }) => ref)).toEqual([undefined, 'pj-0020']);
      expect(await send({ clientRef: 'pj-0020' })).toEqual([200, { ok: true, recorded: true }]);
      expect(taken).not.toHaveBeenCalled();
      expect(await send({ clientRef: 'pj-0019' })).toEqual([200, { ok: true }]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('from two windows at once under one number, it is given once', async () => {
      const progress = await import('../instruction-progress');
      let go = () => {};
      taken.mockImplementation(async () => {
        await new Promise<void>((resolve) => (go = resolve));
        progress.noteInstructionStage(KEY, 'pj-0018', 'queued');
      });
      const both = ['request-1', 'request-2'].map((requestId) => send({ clientRef: 'pj-0018', requestId }));
      await vi.waitFor(() => expect(taken).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 50));
      go();
      expect(await Promise.all(both)).toEqual([
        [200, { ok: true }],
        [200, { ok: true }],
      ]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('that is on record though the model never had it says so', async () => {
      const progress = await import('../instruction-progress');
      ask('a', { clientRef: 'pj-0016' });
      progress.noteInstructionStage(KEY, 'pj-0016', 'starting', 1, 3);
      expect((await read()).body.posts[0]).not.toHaveProperty('undelivered');
      progress.noteInstructionRunEnded(KEY, 'pj-0016', 3);
      expect((await read()).body.posts[0]).toMatchObject({ id: 'a', undelivered: true });
    });

    it('sent again while its turn is being prepared, it is not given a second time', async () => {
      const progress = await import('../instruction-progress');
      progress.noteInstructionStage(KEY, 'pj-0014', 'starting', 1, 4);
      expect(await send({ clientRef: 'pj-0014' })).toEqual([200, { ok: true }]);
      expect(taken).not.toHaveBeenCalled();
      // That turn came to nothing: it goes again, and what became of the first is no answer to this one.
      progress.noteInstructionRunEnded(KEY, 'pj-0014', 4);
      taken.mockImplementation(async () => progress.noteInstructionStage(KEY, 'pj-0014', 'starting', 2, 5));
      expect(await send({ clientRef: 'pj-0014' })).toEqual([200, { ok: true }]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('a next step is for the answer that offered it, and for no later one', async () => {
      say('b');
      expect(await send({ after: 'b' })).toEqual([200, { ok: true }]);
      ask('c');
      expect(await send({ after: 'b' })).toEqual([409, { error: expect.stringContaining('달라져서') }]);
      expect(taken).toHaveBeenCalledTimes(1);
      // Whoever takes it asks once more: it may wait for somebody's word first.
      expect(taken.mock.calls[0][5]).toMatchObject({ after: 'b' });
    });

    it('a next step is of the answer that a rollback, asked for but not run yet, leaves as the last one', async () => {
      ask('a', { timestamp: 10 });
      say('b', { timestamp: 20 });
      ask('c', { timestamp: 30 });
      say('d', { timestamp: 40 });
      Object.assign(session as object, { pendingRewind: { keptUntil: 20, requestedAt: 70, label: 'to b' } });
      expect(ids((await read()).body)).toEqual(['a', 'b']);
      expect(await send({ after: 'b' })).toEqual([200, { ok: true }]);
      expect((await send({ after: 'd' }))[0]).toBe(409);
    });

    it('sent again while the conversation cannot be read, it is not given a second time', async () => {
      talks.of.clear();
      talks.unreadable = true;
      expect(await send({ clientRef: 'pj-0013' })).toEqual([503, { error: expect.stringContaining('읽지 못해서') }]);
      expect(taken).not.toHaveBeenCalled();
      // The dashboard's own field never sends one again: its number is for the display, and it goes in.
      expect(await send({ clientRef: 'pj-0013', requestId: undefined })).toEqual([200, { ok: true }]);
      expect(taken).toHaveBeenCalledTimes(1);
    });

    it('to a task that is closed while its conversation is read is refused', async () => {
      const { get } = talks.of;
      talks.of.get = (id) => {
        session = undefined;
        return get.call(talks.of, id);
      };
      expect((await send({ clientRef: 'pj-0021' }))[0]).toBe(404);
      expect(taken).not.toHaveBeenCalled();
    });

    it('an admin whose words were for another task is not put on the list of this one', async () => {
      const asAdmin = async (task: string) => {
        const { cookie } = await signIn(ADMIN);
        const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
        const headers = { cookie, 'x-csrf-token': me.csrfToken, 'x-admin-mode': 'on' };
        const url = `/api/dashboard/session/${KEY}/command`;
        return (await inject({ method: 'POST', url, headers, payload: { message: 'Go on', task } })).statusCode;
      };
      expect(await asAdmin('task_0')).toBe(409);
      expect(test.vault.mayInstruct(project, ADMIN, 'task_1')).toBe(false);
      expect(await asAdmin('task_1')).toBe(200);
      expect(test.vault.mayInstruct(project, ADMIN, 'task_1')).toBe(true);
    });

    it('that was taken out of the line does not come back by itself', async () => {
      const item = { id: 'w', state: 'cancelled', message: { text: 'Go on', dashboardClientRef: 'pj-0055' } };
      dashboard.setDashboardFollowupHandler({ view: () => ({ items: [item], turnEpoch: 1 }) } as never);
      expect(await send({ clientRef: 'pj-0055' })).toEqual([409, { error: expect.stringContaining('뺀 지시') }]);
      item.state = 'paused';
      expect(await send({ clientRef: 'pj-0055' })).toEqual([200, { ok: true }]);
      expect(taken).not.toHaveBeenCalled();
      dashboard.setDashboardFollowupHandler(null);
    });

    it('that was taken out after it had gone in: the answer that is kept for its request is no answer any more', async () => {
      const request = { clientRef: 'pj-0056', requestId: 'pj-0056aa' };
      expect(await send(request)).toEqual([200, { ok: true }]);
      expect(await send(request)).toEqual([200, { ok: true }]);
      const item = { id: 'w', state: 'cancelled', message: { text: 'Go on', dashboardClientRef: 'pj-0056' } };
      dashboard.setDashboardFollowupHandler({ view: () => ({ items: [item], turnEpoch: 1 }) } as never);
      expect(await send(request)).toEqual([409, { error: expect.stringContaining('뺀 지시') }]);
      expect(taken).toHaveBeenCalledTimes(1);
      dashboard.setDashboardFollowupHandler(null);
    });

    it('again, long after its answer was lost: it is not given twice', async () => {
      ask('a', { clientRef: 'pj-0022' });
      expect(await send({ clientRef: 'pj-0022', requestId: 'pj-0022aa' })).toEqual([200, { ok: true, recorded: true }]);
      const states = new Map([
        ['pj-0033', 'asked'],
        ['pj-0044', 'refused'],
        ['pj-0066', 'approved'],
      ]);
      let decided = Date.now();
      dashboard.setDashboardInstructionApprovals({
        pendingFor: () => [],
        allows: () => true,
        sendsOf: () => [...states].map(([ref, state]) => ({ ref, state, decidedAt: decided })),
      } as never);
      expect(await send({ clientRef: 'pj-0033' })).toEqual([200, { ok: true, pendingApproval: true }]);
      expect(taken).not.toHaveBeenCalled();
      // Let in a moment ago: it is on its way in. Much later, and nowhere to be found, it goes again.
      expect(await send({ clientRef: 'pj-0066' })).toEqual([200, { ok: true, pendingApproval: true }]);
      expect(taken).not.toHaveBeenCalled();
      decided -= 10 * 60_000;
      const { whileUnderWay } = await import('../instruction-progress');
      await whileUnderWay(KEY, 'pj-0066', async () => {
        expect(await send({ clientRef: 'pj-0066' })).toEqual([200, { ok: true, pendingApproval: true }]);
        expect((await read()).body.held).toContainEqual(expect.objectContaining({ ref: 'pj-0066', state: 'approved' }));
      });
      expect(taken).not.toHaveBeenCalled();
      await send({ clientRef: 'pj-0066' });
      expect(taken).toHaveBeenCalledTimes(1);
      await send({ clientRef: 'pj-0044' });
      expect(taken).toHaveBeenCalledTimes(2);
      // Let in long ago and nowhere to be found: the bot stopped before it gave it on.
      expect((await read()).body.held).toContainEqual(expect.objectContaining({ ref: 'pj-0066', state: 'lost' }));
      ask('z', { clientRef: 'pj-0066' });
      expect((await read()).body.held).toContainEqual(expect.objectContaining({ ref: 'pj-0066', state: 'approved' }));
      turns.pop();
      decided = Date.now();
      // Held again under the same number: what waits now is what counts.
      dashboard.setDashboardInstructionApprovals({
        pendingFor: () => [],
        allows: () => true,
        sendsOf: () => ['approved', 'asked'].map((state) => ({ ref: 'pj-0067', state, decidedAt: 1 })),
      } as never);
      expect((await read()).body.held).toEqual([expect.objectContaining({ ref: 'pj-0067', state: 'asked' })]);
      dashboard.setDashboardInstructionApprovals({
        pendingFor: () => [],
        allows: () => true,
        sendsOf: () => [...states].map(([ref, state]) => ({ ref, state, decidedAt: decided })),
      } as never);
      const item = { id: 'w', state: 'cancelled', message: { text: 'Go on', dashboardClientRef: 'pj-0066' } };
      dashboard.setDashboardFollowupHandler({ view: () => ({ items: [item], turnEpoch: 1 }) } as never);
      expect((await read()).body.held).toContainEqual(expect.objectContaining({ ref: 'pj-0066', state: 'cancelled' }));
      // The task closed on it, but the model had it already.
      Object.assign(item, { deliveredAt: 1 });
      expect((await read()).body.held).toContainEqual(expect.objectContaining({ ref: 'pj-0066', state: 'approved' }));
      dashboard.setDashboardFollowupHandler(null);
      // One that nothing kept says so at once.
      const progress = await import('../instruction-progress');
      progress.noteInstructionStage(KEY, 'pj-0066', 'refused');
      expect((await read()).body.held).toContainEqual(expect.objectContaining({ ref: 'pj-0066', state: 'lost' }));
      dashboard.setDashboardInstructionApprovals(null);
    });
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
    // By the number of the plan that is on the screen, for whoever may decide.
    expect((await read()).body.ask).toEqual({ kind: 'card', what: 'plan', revision: 1, may: true });
    Object.assign(session as object, { activityState: 'working' });
    expect((await read()).body.ask).toBeUndefined();
  });

  it('a form of which a part was answered in Slack asks only for the rest', async () => {
    const choices = [{ id: '1', label: 'Both' }];
    const questions = ['q1', 'q2'].map((id) => ({ id, question: id, choices }));
    Object.assign(session as object, {
      activityState: 'waiting',
      actionPanel: {
        channelId: 'C0WORK',
        userId: OWNER,
        waitingForChoice: true,
        pendingQuestion: { type: 'user_choices', question: '', questions },
      },
    });
    const asked = async () => (await read()).body.ask.question.questions.map(({ id }: { id: string }) => id);
    expect(await asked()).toEqual(['q1', 'q2']);
    const { setOpenQuestions } = await import('../../slack/asked-question');
    setOpenQuestions((_session, all) => all.filter(({ id }) => id !== 'q1'));
    expect(await asked()).toEqual(['q2']);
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
