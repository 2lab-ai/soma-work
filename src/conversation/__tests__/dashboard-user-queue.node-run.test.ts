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

  async function boardLine() {
    const res = await web.injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER });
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
    const line = await boardLine();
    expect(line[0]).toMatchObject({ entryId: 'q1', nodes: [{ id: 'node_mine', name: 'owner-mac', online: true }] });
    const owner = await signIn('U1');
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
