import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #1535 (RN-3, V3.1) — 내 맥에서 실행 on the board: a waiting card whose thread has not started yet carries its owner's
 * nodes (only with both switches on), and `POST /api/dashboard/user-queue/:entry/node` takes it out of the line and
 * starts it on the owner's node, once. Only the card's owner — an admin in admin mode neither (R16). With either switch
 * off there is no such action and the board carries no nodes (golden).
 */

const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: 'test-token',
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../admin-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../admin-utils')>()),
  isAdminUser: (id: string) => id === 'U_ADMIN',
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
  getArchiveStore: () => ({ listRecent: () => [] }),
}));
vi.mock('../../channel-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-registry')>()),
  getChannel: (id: string) => (id.startsWith('C') ? { id, isPrivate: false } : undefined),
}));

const AUTH_HEADER = { Authorization: 'Bearer test-token' };

describe('Dashboard — 내 맥에서 실행 (V3.1)', () => {
  let web: typeof import('../web-server');
  let dashboard: any;
  let startedNodes: Array<string | undefined>;
  let queue: any;
  const sockets: any[] = [];

  async function start(on: boolean) {
    vi.resetModules();
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    setRemoteNodesConfig(
      on
        ? { registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }
        : { registration: true, publicUrl: 'https://soma.example.com' },
    );
    const placement = await import('../../remote-node-placement');
    placement.setUserNodeDirectory({
      get: (id) =>
        id === 'node_mine' ? { id, owner: 'U1', name: 'owner-mac', workRoot: '/Users/u1/soma-work' } : undefined,
      ownedBy: (user) =>
        user === 'U1' ? [{ id: 'node_mine', owner: 'U1', name: 'owner-mac', workRoot: '/Users/u1/soma-work' }] : [],
      isOnline: () => true,
      setSandbox: () => {
        throw new Error('unused');
      },
    });
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    const { UserTaskQueue } = await import('../../user-task-queue/user-task-queue');
    const { setActiveUserTaskQueue } = await import('../../user-task-queue/active');
    startedNodes = [];
    queue = new UserTaskQueue({
      store: { load: () => undefined, save: () => undefined },
      limitFor: () => 1,
      runningTasks: (u: string) =>
        u === 'U1' ? [{ sessionKey: 'C1:t1', channel: 'C1', threadTs: 't1', title: 'first task', startedAt: 5 }] : [],
      start: (e: any) => startedNodes.push(e.node),
      interrupt: () => 'stopped' as const,
      newId: () => 'q1',
    });
    setActiveUserTaskQueue({ queue, limits: {} as any, release: vi.fn() });
    // t3: a first message (no session yet) that waits.
    queue.gate({
      userId: 'U1',
      sessionKey: 'C1:t3',
      channel: 'C1',
      threadTs: 't3',
      text: 'request in t3',
      message: { user: 'U1', channel: 'C1', ts: 't3.1', thread_ts: 't3', text: 'request in t3' },
      continuation: 'none',
      admitted: false,
    });
    dashboard.setDashboardSessionAccessor(() => new Map());
    await web.startWebServer({ listen: false });
  }

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    const { setActiveUserTaskQueue } = await import('../../user-task-queue/active');
    setActiveUserTaskQueue(undefined);
    const placement = await import('../../remote-node-placement');
    placement.setUserNodeDirectory(undefined);
    const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
    setRemoteNodesConfig({ registration: false });
    await web?.stopWebServer();
  });

  async function signIn(slackUserId: string) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await web.injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await web.injectWebServer({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, csrf: me.csrfToken as string };
  }

  async function boardLine(headers: Record<string, string> = AUTH_HEADER) {
    const res = await web.injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body).board.userQueue as any[];
  }

  const runOnNode = (headers: Record<string, string>, body: unknown = { nodeId: 'node_mine' }) =>
    web.injectWebServer({
      method: 'POST',
      url: '/api/dashboard/user-queue/q1/node',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });

  it('on: the waiting card carries its owner’s nodes; the owner’s click starts it on the node, once', async () => {
    await start(true);
    const owner = await signIn('U1');
    const line = await boardLine({ cookie: owner.cookie });
    expect(line[0]).toMatchObject({ entryId: 'q1', nodes: [{ id: 'node_mine', name: 'owner-mac', online: true }] });
    const first = await runOnNode({ cookie: owner.cookie, 'x-csrf-token': owner.csrf });
    expect(first.statusCode).toBe(200);
    expect(startedNodes).toEqual(['node_mine']);
    const second = await runOnNode({ cookie: owner.cookie, 'x-csrf-token': owner.csrf });
    expect(second.statusCode).toBeGreaterThanOrEqual(400);
    expect(startedNodes).toEqual(['node_mine']);
  }, 60_000);

  it('on: an admin in admin mode cannot run someone else’s card on a node (R16)', async () => {
    await start(true);
    const admin = await signIn('U_ADMIN');
    const res = await runOnNode({ cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'x-admin-mode': 'on' });
    expect(res.statusCode).toBe(403);
    const viewer = await runOnNode(AUTH_HEADER);
    expect(viewer.statusCode).toBe(403);
    expect(startedNodes).toEqual([]);
  }, 60_000);

  /** The queue column of the first board a dashboard socket gets, and of the next push. */
  async function socketLines(headers: Record<string, string>): Promise<any[][]> {
    const messages: any[] = [];
    const ws = await web.injectWebServerWS('/ws/dashboard', { headers }, (socket: any) => {
      socket.on('message', (data: any) => messages.push(JSON.parse(data.toString())));
    });
    sockets.push(ws);
    const updates = () => messages.filter((m) => m.type === 'session_update');
    await vi.waitFor(() => expect(updates().length).toBeGreaterThan(0));
    const before = updates().length;
    dashboard.broadcastSessionUpdate();
    await vi.waitFor(() => expect(updates().length).toBeGreaterThan(before), { timeout: 5_000 });
    return updates().map((m) => m.board.userQueue ?? []);
  }

  // Review round 1 of #1571 (astra P1 4): the card is public (its channel is), so everyone may see it — but its
  // owner's personal node list (ids, names, online) is the owner's alone: the server leaves it out for anyone else, an
  // admin and the viewer token too, on the board and on every socket push.
  it('on: the nodes on a public waiting card go to its owner only — over HTTP and over the socket', async () => {
    await start(true);
    const owner = await signIn('U1');
    const other = await signIn('U2');
    const admin = await signIn('U_ADMIN');
    expect((await boardLine({ cookie: owner.cookie }))[0].nodes).toHaveLength(1);
    for (const headers of [{ cookie: other.cookie }, { cookie: admin.cookie }, AUTH_HEADER]) {
      const line = await boardLine(headers);
      expect(line[0]).toMatchObject({ entryId: 'q1', privateTask: false });
      expect(line[0].nodes).toBeUndefined();
      expect(JSON.stringify(line)).not.toContain('node_mine');
    }
    // Sockets of the owner and of the others are open together (each push is serialised once per kind of viewer).
    const ownerPushes = socketLines({ cookie: owner.cookie });
    const otherPushes = socketLines({ cookie: other.cookie });
    const adminPushes = socketLines({ cookie: admin.cookie });
    for (const lines of await Promise.all([otherPushes, adminPushes])) {
      for (const line of lines) {
        expect(line[0]?.entryId).toBe('q1');
        expect(JSON.stringify(line)).not.toContain('node_mine');
      }
    }
    for (const line of await ownerPushes)
      expect(line[0].nodes).toEqual([{ id: 'node_mine', name: 'owner-mac', online: true }]);
  }, 60_000);

  it('a switch off: no nodes on the board, no such action', async () => {
    await start(false);
    const line = await boardLine();
    expect(line[0].nodes).toBeUndefined();
    const owner = await signIn('U1');
    const res = await runOnNode({ cookie: owner.cookie, 'x-csrf-token': owner.csrf });
    expect(res.statusCode).toBe(404);
    expect(startedNodes).toEqual([]);
  }, 60_000);
});
