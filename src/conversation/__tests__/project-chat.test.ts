/**
 * A project's chat through the dashboard's own server and sign-in: saying something, what waits for the project's owner,
 * what each person sees of it, stopping, files, and the socket. The chat is the real one over a real vault; its model and
 * the tasks' threads are stand-ins.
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
const { heard } = vi.hoisted(() => ({ heard: vi.fn(async (): Promise<string | undefined> => undefined) }));
vi.mock('../../a2t/voice-note', () => ({ saidInVoiceNote: heard }));
vi.mock('../../session-archive', () => ({ getArchiveStore: () => ({ listRecent: () => [] }) }));

import { ownWords } from '../../projects/chat/approvals';

const OWNER = 'U0OWNER1';
const OTHER = 'U0OTHER1';
const THIRD = 'U0THIRD1';
const ADMIN = 'U0ADMIN1';
const HOST = 'agents.example';
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

type Host = import('../../projects/chat/port').ChatHost;

describe('a project’s chat', () => {
  let web: typeof import('../web-server');
  let active: typeof import('../../projects/chat/active');
  let chats: import('../../projects/chat/service').ProjectChats;
  let test: import('../../test-utils/project-vault').TestVault;
  let project: import('../../projects/vault').Project;
  let base = '';
  let think: Host['think'];
  let leave: ReturnType<Host['leaveFor']>;
  let started: import('../../projects/chat/store').ChatOrder[];
  let waits: Map<string, ReturnType<Host['waitsOf']>>;
  let id = 0;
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
    for (const user of [OWNER, OTHER, THIRD, ADMIN]) settings.setUserProjects(user, true);
    test = (await import('../../test-utils/project-vault')).openTestVault();
    project = test.project(OWNER);
    base = `/api/projects/${project.id}/chat`;
    await (await import('../__fixtures__/public-channel')).registerPublicChannel('C0WORK');
    web = await import('../web-server');
    (await import('../dashboard')).setDashboardSessionAccessor(() => new Map() as never);
    const { boardsOnce } = await import('../project-views');
    active = await import('../../projects/chat/active');
    const { ProjectChats } = await import('../../projects/chat/service');
    const { taskNowOf } = await import('../../projects/chat/task-now');
    leave = undefined;
    started = [];
    waits = new Map();
    think = async () => ({ end: 'done', text: 'Hello.' });
    const host: Host = {
      board: (at) => boardsOnce()(at),
      goesOn: () => false,
      waitsFor: (taskId) => waits.get(taskId)?.[0],
      callOf: async () => undefined,
      answerCall: async () => ({ ok: true }),
      now: (task) => taskNowOf(task, undefined),
      request: async () => ({ ok: true, body: {} }),
      outside: async () => [],
      takeIn: async () => ({ ok: true, body: {} }),
      takeOut: () => ({ ok: true, body: {} }),
      madeBy: () => [],
      waitsOf: (taskId) => waits.get(taskId) ?? [],
      permitsOf: async () => [],
      permit: async () => undefined,
      lastAnswer: async () => undefined,
      lastSaid: async () => [],
      linkOf: () => '/task',
      startTask: async (_project, order) => {
        started.push(order);
        return { state: 'sent', threadKey: 'C0WORK-1' };
      },
      sendToTask: async () => ({ state: 'sent' }),
      recall: () => false,
      inLine: () => false,
      isUnread: () => false,
      pullState: () => undefined,
      findOrder: async () => undefined,
      reopen: async () => ({ ok: false, message: 'no' }),
      leaveFor: () => leave,
      nameOf: (user) => user,
      langOf: () => 'ko',
      account: async () => ({ env: {}, model: 'm' }),
      think: (input) => think(input),
      ask: async () => ({ end: 'failed', text: '' }),
      remind: async () => {},
      reads: () => true,
      changed: (projectId) => active.projectChatChanged(projectId, false),
      growing: (projectId) => active.projectChatChanged(projectId, true),
    };
    chats = new ProjectChats(host, test.dir);
    active.setProjectChats(chats);
    await chats.boot();
    await web.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    chats.shutdown();
    active.setProjectChats(undefined);
    await web.stopWebServer();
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
  async function call(who: string, method: 'GET' | 'POST', under = '', payload?: object, headers = {}) {
    const answer = await inject({
      method,
      url: base + under,
      headers: { ...(await signIn(who)), ...headers, ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(payload ? { payload: JSON.stringify(payload) } : {}),
    });
    return {
      status: answer.statusCode,
      body: answer.headers['content-type']?.toString().includes('json') ? JSON.parse(answer.body) : answer.body,
      headers: answer.headers,
    };
  }
  const say = (who: string, text: string, more = {}, headers = {}) => {
    id += 1;
    return call(who, 'POST', '', { requestId: `req-0000000${id}`, text, ...more }, headers);
  };
  const seen = async (who: string) => (await call(who, 'GET')).body.posts as Record<string, any>[];
  const answered = async (n: number) =>
    vi.waitFor(() => {
      expect(chats.chat(project.id).read().posts).toHaveLength(n);
      expect(chats.chat(project.id).read().turn).toBeUndefined();
    });

  it('what its owner writes is answered in the same chat, and the same request is one post', async () => {
    const body = { requestId: 'req-00000abc', text: 'hello' };
    let asked = 0;
    think = async () => {
      asked += 1;
      return { end: 'done', text: 'Hello.' };
    };
    expect((await call(OWNER, 'POST', '', body)).body).toMatchObject({ ok: true });
    await answered(2);
    expect((await call(OWNER, 'POST', '', body)).status).toBe(200);
    // What was said after it is answered: a second answer to the first would have come before that.
    await say(OWNER, 'and now');
    await answered(4);
    expect(asked).toBe(2);
    expect(await seen(OWNER)).toMatchObject([
      { by: 'person', text: 'hello', mine: true, state: 'answered', requestId: 'req-00000abc' },
      { by: 'project', text: 'Hello.' },
      { by: 'person', text: 'and now' },
      { by: 'project' },
    ]);
    expect((await call(OWNER, 'GET')).body).toMatchObject({ more: false });
  });

  it('takes nothing empty, too long, or without a number of its own; nothing when it is archived', async () => {
    expect((await say(OWNER, '  ')).status).toBe(400);
    expect((await say(OWNER, 'x'.repeat(12_001))).status).toBe(400);
    expect((await call(OWNER, 'POST', '', { text: 'hello' })).status).toBe(400);
    const file = { name: 'a.txt', mimetype: 'text/plain', data: DOT };
    for (const attachments of [Array(11).fill(file), [{ ...file, data: 'no base64!' }], [{ data: DOT }], 'a.txt']) {
      expect((await say(OWNER, 'look', { attachments })).status).toBe(400);
    }
    // Refused is refused: nothing is kept, and nobody answers.
    expect(chats.chat(project.id).read()).toMatchObject({ posts: [] });
    expect(chats.chat(project.id).read().turn).toBeUndefined();
    expect(fs.existsSync(path.join(test.dir, 'project-vault', project.id, 'chat-files'))).toBe(false);
    test.vault.setArchived(project.id, true);
    expect((await say(OWNER, 'hello')).status).toBe(409);
    expect((await call(OWNER, 'GET')).body.posts).toEqual([]);
  });

  it('a request that was taken stays taken: its lost answer is given again after the project was archived', async () => {
    const body = { requestId: 'req-00000abc', text: 'hello' };
    const first = (await call(OWNER, 'POST', '', body)).body;
    await answered(2);
    test.vault.setArchived(project.id, true);
    // Known by what is on disk, not by this process.
    chats.forget(project.id);
    expect(await call(OWNER, 'POST', '', body)).toMatchObject({ status: 200, body: first });
    // By its number and its person: the same number of someone else is another request.
    expect((await call(OTHER, 'POST', '', body)).status).toBe(409);
  });

  describe('someone else (O17, S11)', () => {
    it('their words wait for the owner; until then only they, the owner and an admin read them', async () => {
      expect((await say(OTHER, 'paint it')).body).toMatchObject({ ok: true, held: true });
      expect(await seen(OTHER)).toMatchObject([{ text: 'paint it', state: 'held', mine: true }]);
      expect(await seen(OWNER)).toMatchObject([{ text: 'paint it', state: 'held', name: OTHER }]);
      expect(await seen(ADMIN)).toMatchObject([{ text: 'paint it', state: 'held', name: OTHER }]);
      expect(await seen(THIRD)).toEqual([]);
      leave = { by: OWNER };
      chats.look();
      await answered(2);
      expect(await seen(OTHER)).toMatchObject([{ state: 'answered' }, { text: 'Hello.' }]);
    });

    it('an admin in 관리자 모드 is not asked about; one who is not in it is', async () => {
      expect((await say(ADMIN, 'paint it')).body).toMatchObject({ held: true });
      // To say so is not enough: who is no admin is asked about all the same.
      expect((await say(OTHER, 'me too', {}, { 'x-admin-mode': 'on' })).body).toMatchObject({ held: true });
      const { body } = await say(ADMIN, 'paint it now', {}, { 'x-admin-mode': 'on' });
      expect(body).toMatchObject({ ok: true });
      expect(body).not.toHaveProperty('held');
      expect(chats.chat(project.id).read().posts[2]).toMatchObject({ letInBy: ADMIN });
    });

    it('what they spoke on the page is their word; any other recording is read as what they quote', async () => {
      heard.mockResolvedValue('Publish the release.\nToday.');
      const note = { name: 'voice-20270101-120000.m4a', mimetype: 'audio/mp4', data: DOT };
      await say(OWNER, 'listen', { attachments: [{ ...note, spoken: true }] });
      await answered(2);
      await say(OWNER, 'listen', { attachments: [{ ...note, name: 'meeting.m4a' }] });
      await answered(4);
      const own = chats
        .chat(project.id)
        .read()
        .posts.filter(({ by }) => by === 'person');
      expect(own.map(({ text }) => ownWords(text).text)).toEqual(['listen\n\nPublish the release.\nToday.', 'listen']);
      expect(own[1].text).toBe('listen\n\n> meeting.m4a\n> Publish the release.\n> Today.');
    });

    it('an approval on its way says that it arrived once it has', async () => {
      const chat = chats.chat(project.id);
      const { post } = chat.say({ userId: OWNER, text: 'merge it' });
      const order = {
        ...{ key: 'k', runId: 'r#1', rootPostId: post.id, words: 'merge it', userId: OWNER, how: 'again' as const },
        ...{
          title: 'T',
          text: 'x',
          taskId: 't-1',
          approval: { quote: 'merge it', at: 1, asOf: post.id, other: ['x'] },
        },
      };
      const { order: made } = chat.beginOrder(order);
      const turn = chat.startTurn({ kind: 'person', userId: OWNER, postIds: [post.id], eventIds: [] });
      const tasks = [{ taskId: 't-1', how: 'passing' as const }];
      chat.endTurn(turn.id, { post: { id: 'a-1', text: 'Passed on.', tasks }, posts: 'answered' });
      const how = async () =>
        (await seen(OWNER)).flatMap(({ tasks: each = [] }: any) => each.map((ref: any) => ref.how));
      test.join(project, 't-1');
      expect(await how()).toEqual(['passing']);
      chat.settleOrder(made.id, 'sent');
      expect(await how()).toEqual(['approved']);
    });

    it('a spoken word comes before what was written after it, and holds up what goes by earlier ones until it is there', async () => {
      let heardIt = (_text: string) => {};
      heard.mockReturnValueOnce(new Promise<string>((resolve) => (heardIt = resolve)));
      const note = { name: 'voice-20270101-120000.m4a', mimetype: 'audio/mp4', data: DOT, spoken: true };
      const spoken = say(OWNER, '', { attachments: [note] });
      await vi.waitFor(() => expect(chats.chat(project.id).hasNewWords()).toBe(true));
      const typed = say(OWNER, 'No, hold it.');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(chats.chat(project.id).read().posts).toEqual([]);
      heardIt('Merge it.');
      await Promise.all([spoken, typed]);
      const words = chats
        .chat(project.id)
        .read()
        .posts.filter(({ by }) => by === 'person');
      expect(words.map(({ text }) => text)).toEqual(['Merge it.', 'No, hold it.']);
      expect(chats.chat(project.id).isAwaiting(OWNER)).toBe(false);
    });

    it('whoever was taken out of the project while their note was written down has said nothing', async () => {
      let heardIt = (_text: string) => {};
      heard.mockReturnValueOnce(new Promise<string>((resolve) => (heardIt = resolve)));
      const note = { name: 'voice-20270101-120000.m4a', mimetype: 'audio/mp4', data: DOT, spoken: true };
      const spoken = say(OWNER, '', { attachments: [note] });
      await vi.waitFor(() => expect(chats.chat(project.id).hasNewWords()).toBe(true));
      test.vault.setArchived(project.id, true);
      heardIt('Merge it.');
      expect((await spoken).status).toBe(409);
      expect(chats.chat(project.id).read().posts).toEqual([]);
      expect(chats.chat(project.id).isAwaiting(OWNER)).toBe(false);
    });

    it('a chat of a project they cannot see is a 404, whatever they ask for and however real it is', async () => {
      // A post with a file, a suggestion, one that failed, and a reply that is being written.
      think = async (input) => {
        const suggest = input.tools.find(({ name }) => name === 'suggest_tasks');
        await suggest?.run({ items: [{ title: 'Paint', context: '' }] });
        return { end: 'done', text: 'Shall I?' };
      };
      await say(OWNER, 'look', { attachments: [{ name: 'a.png', mimetype: 'image/png', data: DOT }] });
      await answered(2);
      think = async () => ({ end: 'failed', text: '', error: 'no' });
      await say(OWNER, 'again');
      await answered(3);
      const [asked, answer, failed] = await seen(OWNER);
      think = (input) =>
        new Promise((resolve) => {
          input.signal.addEventListener('abort', () => resolve({ end: 'stopped', text: '' }));
        });
      await say(OWNER, 'and now');
      const { turn } = (await call(OWNER, 'GET')).body.busy;
      const before = JSON.stringify(chats.chat(project.id).read());
      const asks = [
        ['GET', ''],
        ['POST', '', { requestId: 'req-000000ff', text: 'x' }],
        ['POST', '/stop', { turn }],
        ['POST', `/posts/${failed.id}/again`, {}],
        ['POST', `/suggestions/${answer.suggestions[0].id}`, {}],
        ['GET', `/files/${asked.files[0].id}`],
      ] as const;
      // The same page of the owner without the token of their own page: nothing is changed by it.
      for (const [method, under, body] of asks.filter(([each]) => each === 'POST')) {
        expect((await call(OWNER, method, under, body, { 'x-csrf-token': 'someone-else' })).status).toBe(403);
      }
      test.vault.setShare(project.id, 'owner');
      for (const [method, under, body] of asks) expect((await call(OTHER, method, under, body)).status).toBe(404);
      expect(JSON.stringify(chats.chat(project.id).read())).toBe(before);
      expect(started).toEqual([]);
      expect((await call(OWNER, 'GET', `/files/${asked.files[0].id}`)).status).toBe(200);
    });

    it('what was offered to be done with a task they cannot see is not told, not even what it is', async () => {
      const chat = chats.chat(project.id);
      const { post } = chat.say({ userId: OWNER, text: 'tidy up' });
      const turn = chat.startTurn({ kind: 'person', userId: OWNER, postIds: [post.id], eventIds: [] });
      test.join(project, 't-open');
      test.join(project, 't-shut', { channelId: 'C0SHUT', title: 'The merger' });
      const act = (id: string, taskId: string) => ({
        ...{ id, act: 'close' as const, tasks: [{ taskId, title: taskId }], because: `why ${id}` },
        ...{ at: 1, state: 'open' as const },
      });
      const acts = [act('x-1', 't-open'), act('x-2', 't-shut')];
      chat.endTurn(turn.id, { post: { id: 'a-1', text: 'Shall I?', acts }, posts: 'answered' });
      const ids = async (who: string) =>
        (await seen(who)).flatMap(({ acts: each = [] }: any) => each.map((x: any) => x.id));
      expect(await ids(OWNER)).toEqual(['x-1', 'x-2']);
      expect(await ids(OTHER)).toEqual(['x-1']);
      expect(JSON.stringify(await seen(OTHER))).not.toContain('why x-2');
    });

    it('a post about a task in a private conversation, and its chip, are not sent to them (S12)', async () => {
      test.join(project, 'open1', { channelId: 'C0WORK' });
      test.join(project, 'secret1', { channelId: 'C0SECRET' });
      const store = chats.chat(project.id);
      const post = (text: string, tasks: string[], about: string[] = []) => {
        const turn = store.startTurn({ kind: 'report', userId: OWNER, postIds: [], eventIds: [] });
        store.endTurn(turn.id, {
          posts: 'answered',
          post: {
            id: `a-${text}`,
            text,
            tasks: tasks.map((taskId) => ({ taskId, how: 'report' as const })),
            asked: tasks.flatMap((taskId) =>
              ['p1', 'p2'].map((id) => ({ id, taskId, kind: 'permission' as const, text: `Bash ${taskId}` })),
            ),
            suggestions: [
              { id: `s-${text}`, title: 'Go on', context: '', state: 'open', taskId: tasks[tasks.length - 1], ...said },
            ],
            about,
          },
          about,
          usage: { costUsd: 1, tokens: { input: 10, output: 1, cacheWrite: 0, cacheRead: 0 } },
        });
      };
      const said = { userId: OWNER, rootPostId: 'u-1', words: '' };
      post('open news', ['open1', 'secret1']);
      post('secret news', ['secret1'], ['secret1']);
      expect((await seen(OWNER)).map(({ text, tasks }) => [text, tasks.length])).toEqual([
        ['open news', 2],
        ['secret news', 1],
      ]);
      const theirs = await call(OTHER, 'GET');
      expect(theirs.body.posts).toMatchObject([{ text: 'open news', tasks: [{ taskId: 'open1' }] }]);
      expect(theirs.body.posts[0]).not.toHaveProperty('suggestions');
      expect((await seen(OWNER))[0].suggestions).toHaveLength(1);
      expect(JSON.stringify(theirs.body)).not.toContain('secret');
      expect(await seen(ADMIN)).toHaveLength(2);
      // What the chat used on it is in no sum of theirs either.
      const used = async (who: string) => {
        const at = async (url: string) =>
          JSON.parse((await inject({ method: 'GET', url, headers: await signIn(who) })).body);
        const view = await at(`/api/projects/${project.id}`);
        const [row] = (await at('/api/projects')).projects;
        return [view.chatUsage.turns, view.chatUsage.costUsd, view.usage.tokens.input, view.costUsd, row.costUsd];
      };
      expect(await used(OTHER)).toEqual([1, 1, 10, 1, 1]);
      expect(await used(OWNER)).toEqual([2, 2, 20, 2, 2]);
      expect(await used(ADMIN)).toEqual([2, 2, 20, 2, 2]);
    });

    it('may not start a suggestion of it, or answer for someone', async () => {
      think = async (input) => {
        await input.tools
          .find(({ name }) => name === 'suggest_tasks')
          ?.run({ items: [{ title: 'Paint', context: '' }] });
        return { end: 'done', text: 'Shall I?' };
      };
      await say(OWNER, 'the rocket');
      await answered(2);
      const [{ id: suggestion }] = (await seen(OTHER))[1].suggestions;
      expect((await call(OTHER, 'POST', `/suggestions/${suggestion}`, {})).status).toBe(403);
      expect((await call(OWNER, 'POST', `/suggestions/${suggestion}`, {})).status).toBe(200);
      expect((await call(OWNER, 'POST', `/suggestions/${suggestion}`, {})).status).toBe(409);
      expect(started).toHaveLength(1);
      expect((await call(OTHER, 'POST', `/posts/${chats.chat(project.id).read().posts[0].id}/again`, {})).status).toBe(
        403,
      );
    });
  });

  it('a reply is stopped by whoever may; one that failed is asked for again', async () => {
    let stopped = false;
    think = (input) =>
      new Promise((resolve) => {
        input.onText?.('Half an');
        input.signal.addEventListener('abort', () => {
          stopped = true;
          resolve({ end: 'stopped', text: 'Half an' });
        });
      });
    await say(OWNER, 'hello');
    await vi.waitFor(async () => expect((await call(OWNER, 'GET')).body.busy).toMatchObject({ kind: 'person' }));
    const { turn } = (await call(OWNER, 'GET')).body.busy;
    expect((await call(OTHER, 'POST', '/stop', { turn })).status).toBe(403);
    // The reply that was on the page when it was pressed has ended: this one is not it.
    expect((await call(OWNER, 'POST', '/stop', { turn: 't-0000000000000000' })).body).toEqual({
      ok: true,
      stopped: false,
    });
    expect((await call(OWNER, 'POST', '/stop', {})).body).toEqual({ ok: true, stopped: false });
    expect(stopped).toBe(false);
    // Not who asked, but one who may instruct the project.
    test.vault.allow(project.id, { userId: THIRD, by: OWNER });
    expect((await call(THIRD, 'POST', '/stop', { turn })).body).toEqual({ ok: true, stopped: true });
    await answered(2);
    expect(stopped).toBe(true);
    expect((await seen(OWNER))[1]).toMatchObject({ text: 'Half an', cut: 'stopped' });
    think = async () => ({ end: 'failed', text: '', error: 'no' });
    await say(OWNER, 'again');
    await answered(3);
    const failed = (await seen(OWNER))[2];
    expect(failed).toMatchObject({ state: 'failed' });
    think = async () => ({ end: 'done', text: 'Now.' });
    // It would be answered on their account: nobody asks for it but them.
    expect((await call(THIRD, 'POST', `/posts/${failed.id}/again`, {})).status).toBe(403);
    expect((await call(OWNER, 'POST', `/posts/${failed.id}/again`, {})).status).toBe(200);
    await answered(4);
    expect((await call(OWNER, 'POST', `/posts/${failed.id}/again`, {})).status).toBe(409);
  });

  it('a picture is shown, any other file only downloaded, each for who sees its post', async () => {
    const files = [
      { name: 'a b.png', mimetype: 'image/png', data: DOT },
      { name: "x (1)'s.html", mimetype: 'text/html', data: Buffer.from('<script>1</script>').toString('base64') },
    ];
    await say(OTHER, 'look', { attachments: files });
    const [post] = await seen(OTHER);
    expect(post.files.map((file: { name: string }) => file.name)).toEqual(['a b.png', "x (1)'s.html"]);
    const [picture, page] = await Promise.all(
      post.files.map((file: { id: string }) => call(OWNER, 'GET', `/files/${file.id}`)),
    );
    expect([picture.status, picture.headers['content-type'], picture.headers['content-disposition']]).toEqual([
      200,
      'image/png',
      "inline; filename*=UTF-8''a%20b.png",
    ]);
    expect(page.headers['content-type']).toBe('application/octet-stream');
    expect(page.headers['content-disposition']).toBe("attachment; filename*=UTF-8''x%20%281%29%27s.html");
    expect(page.headers['cache-control']).toBe('private, no-store');
    // Someone who sees the project and not these words, which still wait for the owner.
    expect(await seen(THIRD)).toEqual([]);
    for (const { id: file } of post.files) expect((await call(THIRD, 'GET', `/files/${file}`)).status).toBe(404);
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect((await call(OWNER, 'GET', '/files/f-0000000000000000')).status).toBe(404);
    expect((await call(OWNER, 'GET', '/files/..%2Fproject.json')).status).toBe(404);
  });

  it('older posts come a page at a time, each once', async () => {
    const said = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, n) => ({
        id: `u-${from + n}`,
        at: from + n,
        by: 'person',
        userId: OWNER,
        text: `m${from + n}`,
        state: 'answered',
      }));
    const folder = path.join(test.dir, 'project-vault', project.id);
    const usage = { tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, costUsd: 0, turns: 0 };
    const kept = { version: 1, createdAt: 1, openedAt: 1, rolled: 2, events: [], orders: [], usage };
    fs.writeFileSync(path.join(folder, 'chat-1.json'), JSON.stringify({ version: 1, posts: said(0, 40) }));
    // The bot died between the two writes of a roll: one post is in both files.
    fs.writeFileSync(path.join(folder, 'chat-2.json'), JSON.stringify({ version: 1, posts: said(40, 131) }));
    fs.writeFileSync(path.join(folder, 'chat.json'), JSON.stringify({ ...kept, posts: said(130, 231) }));
    let page = (await call(OWNER, 'GET')).body;
    const texts: string[] = page.posts.map(({ text }: { text: string }) => text);
    const old: string[] = [];
    expect(texts).toHaveLength(60);
    while (page.more) {
      page = (await call(OWNER, 'GET', `?before=${page.posts[0].id}`)).body;
      texts.unshift(...page.posts.map(({ text }: { text: string }) => text));
      old.unshift(...page.posts.flatMap((post: { text: string; old?: true }) => (post.old ? [post.text] : [])));
    }
    // Those of the older files say so: nothing can be done with them any more.
    expect(old).toEqual(Array.from({ length: 130 }, (_, n) => `m${n}`));
    expect(texts).toEqual(Array.from({ length: 231 }, (_, n) => `m${n}`));
  });

  it('an admin who has the sandbox off for their tasks writes in it like anyone (a project’s tasks run in one anyway)', async () => {
    process.env.SOMA_SANDBOX_OFF_ALLOWED = 'true';
    (await import('../../user-settings-store')).userSettingsStore.setUserSandboxDisabled(ADMIN, true);
    const { sandboxOffFor } = await import('../../sandbox/sandbox-state');
    expect(sandboxOffFor(ADMIN)).toBe(true);
    const own = test.project(ADMIN);
    base = `/api/projects/${own.id}/chat`;
    expect((await say(ADMIN, 'hello')).status).toBe(200);
  });

  it('a chat that cannot be read is told as that, and its cost as missing from the sum; its tasks’ is there', async () => {
    test.join(project, 'open1', { channelId: 'C0WORK', costUsd: 2 });
    think = async () => ({
      end: 'done',
      text: 'Hello.',
      usage: { totalCostUsd: 1, inputTokens: 1, outputTokens: 1 } as never,
    });
    await say(OWNER, 'hello');
    await answered(2);
    const view = async () =>
      JSON.parse(
        (await inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: await signIn(OWNER) })).body,
      );
    const read = await view();
    expect(read).toMatchObject({ costUsd: 3, chatUsage: { costUsd: 1 } });
    expect(read).not.toHaveProperty('chatUnread');
    vi.spyOn(chats.chat(project.id), 'read').mockImplementation(() => {
      throw new Error('EIO');
    });
    expect((await call(OWNER, 'GET')).status).toBe(500);
    const unread = await view();
    expect(unread).toMatchObject({ chatUnread: true, costUsd: 2 });
    expect(unread).not.toHaveProperty('chatUsage');
  });

  it('before anyone may speak in it the page gets an empty one, and nothing is written', async () => {
    expect((await call(OTHER, 'GET')).body).toEqual({ posts: [], more: false });
    expect(chats.chat(project.id).exists()).toBe(false);
    await call(OWNER, 'GET');
    expect(chats.chat(project.id).read().openedAt).toBeTypeOf('number');
    active.setProjectChats(undefined);
    expect((await call(OWNER, 'GET')).status).toBe(503);
  });

  it('the socket brings posts and the reply as it is written, to the others only that there is one', async () => {
    const page = async (who: string) => {
      const got: any[] = [];
      const socket = await web.injectWebServerWS(
        `/ws/projects?id=${project.id}`,
        { headers: { host: HOST, origin: `https://${HOST}`, ...(await signIn(who)) } },
        (ws) => ws.on('message', (data) => got.push(JSON.parse(String(data)))),
      );
      return { got, of: (type: string) => got.filter((message) => message.type === type), socket };
    };
    const own = await page(OWNER);
    const other = await page(OTHER);
    let finish = () => {};
    think = (input) =>
      new Promise((resolve) => {
        input.onText?.('Half an');
        finish = () => resolve({ end: 'done', text: 'Half an answer.' });
      });
    await say(OWNER, 'hello');
    await vi.waitFor(() => expect(own.of('reply').map(({ reply }) => reply?.text)).toContain('Half an'));
    await vi.waitFor(() =>
      expect(other.of('chat').slice(-1)[0].chat.busy).toMatchObject({ kind: 'person', stops: false }),
    );
    expect(JSON.stringify(other.got)).not.toContain('Half an');
    finish();
    await vi.waitFor(() =>
      expect(own.of('chat').slice(-1)[0].chat.posts.slice(-1)[0]).toMatchObject({ text: 'Half an answer.' }),
    );
    await vi.waitFor(() => expect(own.of('reply').slice(-1)[0].reply).toBeNull());
    expect(own.of('chat').slice(-1)[0].chat).not.toHaveProperty('busy');
    // The other page has the whole answer by now, and never had a part of it.
    await vi.waitFor(() =>
      expect(other.of('chat').slice(-1)[0].chat.posts.slice(-1)[0]).toMatchObject({ text: 'Half an answer.' }),
    );
    expect(other.of('reply').map(({ reply }) => reply?.text ?? null)).toEqual(other.of('reply').map(() => null));
    own.socket.terminate();
    other.socket.terminate();
  });

  it('a request that is left to its person comes with the chat, for who may answer it and nobody else', async () => {
    const key = 'C0WORK-100.000';
    const question = {
      type: 'user_choice' as const,
      question: 'Merge it?',
      choices: [
        { id: '1', label: 'Yes' },
        { id: '2', label: 'No' },
      ],
    };
    const session = {
      sessionId: 'sid-1',
      taskId: 'task_1',
      ownerId: OWNER,
      channelId: 'C0WORK',
      threadTs: '100.000',
      state: 'MAIN',
      activityState: 'waiting',
      title: 'Release',
      lastActivity: new Date(),
      actionPanel: { channelId: 'C0WORK', userId: OWNER, waitingForChoice: true, pendingQuestion: question },
    };
    test.join(project, 'task_1', { sessionKey: key });
    (await import('../dashboard')).setDashboardSessionAccessor(() => new Map([[key, session]]) as never);
    const { setTaskSessions } = await import('../../projects/lifecycle');
    setTaskSessions({ keyOf: (task) => (task === 'task_1' ? key : undefined), halt: () => undefined });
    waits.set('task_1', [{ kind: 'question', id: 'q1', text: 'Merge it?' }]);
    think = async () => ({ end: 'done', text: 'NOTHING_NEW' });
    chats.open(project.id);
    const requests = async (who: string) => (await call(who, 'GET')).body.requests;
    // The project has not looked at it yet.
    expect(await requests(OWNER)).toBeUndefined();
    chats.look();
    await vi.waitFor(() => expect([...chats.requests(project.id).keys()]).toEqual(['task_1']), 5_000);
    expect(await requests(OWNER)).toEqual([
      { taskId: 'task_1', sessionKey: key, ask: { kind: 'question', question, seen: expect.any(String) } },
    ]);
    expect(await requests(OTHER)).toBeUndefined();
    setTaskSessions(undefined);
  });

  it('what the project answered, with the words it rests on for who may read them, and what tasks made', async () => {
    const link = {
      kind: 'pr' as const,
      url: 'https://github.com/o/r/pull/1',
      label: 'o/r#1',
      state: 'merged' as const,
    };
    test.join(project, 'task_1', { links: [link] });
    test.join(project, 'secret', { channelId: 'G0SECRET' });
    think = async () => ({ end: 'done', text: 'Hidden.' });
    await say(OWNER, '배포해');
    await answered(2);
    const chat = chats.chat(project.id);
    const [post] = chat.read().posts;
    const decided = (taskId: string) => ({
      taskId,
      kind: 'permission' as const,
      what: 'Bash',
      answer: 'approve',
      because: 'It runs /srv/secret-place.',
      asked: OWNER,
      said: { postId: post.id, words: '배포해', at: 5 },
      at: 6,
      state: 'done' as const,
    });
    const turn = chat.startTurn({ kind: 'report', userId: OWNER, postIds: [], eventIds: [] });
    chat.endTurn(turn.id, {
      posts: 'answered',
      post: {
        id: 'a-1',
        text: '',
        decided: [decided('task_1'), decided('secret')],
        results: [{ taskId: 'task_1', kind: 'pr', title: 'The fix', url: link.url }],
      },
    });
    const last = async (who: string) => (await seen(who)).slice(-1)[0];
    expect(await last(OTHER)).toMatchObject({
      decided: [{ taskId: 'task_1', what: 'Bash', said: { at: 5, words: '배포해' } }],
      results: [{ title: 'The fix', url: link.url, state: 'merged' }],
    });
    expect((await last(OTHER)).decided).toHaveLength(1);
    // What a command would run is for whoever was asked about it, and so is what may tell of it.
    expect(JSON.stringify(await last(OTHER))).not.toContain('/srv/secret-place');
    expect((await last(OWNER)).decided[0].because).toContain('/srv/secret-place');
    // Where they wrote it is not for the other one.
    chat.read().posts[0].about = ['secret'];
    expect((await last(OTHER)).decided[0].said).toEqual({ at: 5 });
    expect((await last(OWNER)).decided).toHaveLength(2);
  });

  describe('what the project offers to do (O29, O30)', () => {
    const offer = async (act = 'take_out') => {
      test.vault.join(project.id, {
        taskId: 'task_1',
        sessionKey: 'C0WORK-1',
        channelId: 'C0WORK',
        ownerId: OWNER,
        title: 'Paint',
        request: '',
        result: '',
        lastActivityAt: 0,
        costUsd: 0,
        links: [],
      });
      think = async (input) => {
        const tool = input.tools.find(({ name }) => name === 'act_on_tasks');
        await tool?.run({ act, tasks: ['task_1'], because: 'It is other work.' });
        return { end: 'done', text: '' };
      };
      await say(OWNER, 'how is it');
      await answered(2);
      return (await seen(OWNER))[1].acts[0];
    };

    it('whoever may instruct the project says yes or no, once; others see it and cannot', async () => {
      const act = await offer();
      expect(act).toMatchObject({
        act: 'take_out',
        name: '프로젝트에서 빼기',
        state: 'open',
        may: true,
        tasks: [{ taskId: 'task_1', title: 'Paint' }],
      });
      expect((await seen(OTHER))[1].acts[0]).not.toHaveProperty('may');
      expect((await call(OTHER, 'POST', `/acts/${act.id}`, { yes: true })).status).toBe(409);
      expect((await call(OWNER, 'POST', `/acts/${act.id}`, {})).status).toBe(400);
      expect((await call(OWNER, 'POST', `/acts/${act.id}`, { yes: false })).status).toBe(200);
      expect((await call(OWNER, 'POST', `/acts/${act.id}`, { yes: true })).status).toBe(409);
      expect((await seen(OWNER))[1].acts[0]).toMatchObject({ state: 'declined', by: expect.any(String) });
    });
  });

  describe('the bot asks its own routes for a person', () => {
    it('with their rights, never an admin’s, and nobody else can say so', async () => {
      const url = `/api/projects/${project.id}`;
      expect((await web.requestAs(OWNER, 'GET', url)).status).toBe(200);
      expect((await web.requestAs(OWNER, 'POST', `${url}/chat`, { requestId: 'req-00000abc', text: 'x' })).status).toBe(
        200,
      );
      const { setDashboardSessionAccessor } = await import('../dashboard');
      const session = { ownerId: OWNER, channelId: 'C0WORK', threadTs: '1', taskId: 't', lastActivity: new Date() };
      setDashboardSessionAccessor(() => new Map([['C0WORK-1', session]]) as never);
      const stop = (who: string) => web.requestAs(who, 'POST', '/api/dashboard/session/C0WORK-1/stop', { task: 't' });
      expect((await stop(ADMIN)).status).toBe(403);
      expect((await stop(OTHER)).status).toBe(403);
      expect((await stop(OWNER)).status).not.toBe(403);
      // Outside of it a request without a sign-in is nobody's.
      expect((await inject({ method: 'GET', url })).statusCode).toBe(401);
    });

    it('never over a connection, whoever is asked for around it', async () => {
      const { Socket } = await import('node:net');
      const { actAs, hostActorOf } = await import('../host-actor');
      const over = (socket: unknown) => actAs(OWNER, async () => hostActorOf({ raw: { socket } } as never));
      expect(await over({})).toBe(OWNER);
      expect(await over(new Socket())).toBeUndefined();
      expect(hostActorOf({ raw: { socket: {} } } as never)).toBeUndefined();
      expect(() => actAs('', async () => 1)).toThrow();
    });
  });
});
