/**
 * V4c.3 (#1533, RN-4c, R21 — review R1 of #1553), kept by RN-7 (#1538) for a host with a remote-node switch off (no
 * node reads installed — `setCodeChangesNodeFiles` unset): a node card's 변경점 tab reads nothing of this host. Its
 * checkouts are on its node, so the list and one file's layers answer 409 `node_card_unsupported` with "노드 카드에서는
 * 아직 지원 안 함" — no refresh is asked for and the store is not read; the node-file route too. Any other card is
 * answered as before. With both switches on, `code-changes-routes.node-card.test.ts`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VIEWER_TOKEN = 'test-token';
const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: VIEWER_TOKEN,
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};
const paths = vi.hoisted(() => ({ dataDir: '' }));

vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../env-paths', () => ({
  IS_DEV: true,
  get DATA_DIR() {
    return paths.dataDir;
  },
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
  getArchiveStore: () => ({ listRecent: vi.fn().mockReturnValue([]) }),
}));

const AUTH_HEADER = { Authorization: `Bearer ${VIEWER_TOKEN}` };
const CONVERSATION = {
  id: 'conv-1',
  channelId: 'C1',
  threadTs: '1.1',
  ownerId: 'U_OWNER',
  title: 'W',
  createdAt: 1,
  updatedAt: 2,
  turns: [],
};
const NODE_CARD = { conversationId: 'conv-1', nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' } };

describe('code changes API — a node card on a host without node reads (R21, as before RN-7)', () => {
  let web: typeof import('../web-server');
  let routes: typeof import('../code-changes-routes');
  let read: ReturnType<typeof vi.fn>;
  const refresher = vi.fn(async () => true);

  beforeEach(async () => {
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-cc-node-'));
    web = await import('../web-server');
    routes = await import('../code-changes-routes');
    const { getConversation } = await import('../recorder');
    (getConversation as any).mockImplementation(async (id: string) =>
      id === 'conv-1' || id === 'conv-a' || id === 'conv-b' ? { ...CONVERSATION, id } : null,
    );
    const { getCodeChangesStore } = await import('../../code-changes/store');
    read = vi.spyOn(getCodeChangesStore(), 'read') as unknown as ReturnType<typeof vi.fn>;
    routes.setCodeChangesRefresher(refresher);
    // A remote-node switch off: the daemon installs no node reads.
    routes.setCodeChangesNodeFiles(undefined);
    refresher.mockClear();
    await web.startWebServer({ listen: false });
    // Loading the web server takes long on a busy host.
  }, 60_000);

  afterEach(async () => {
    routes.setCodeChangesRefresher(undefined);
    routes.setCodeChangesSessionOf(undefined);
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  it.each([
    ['the list', '/api/dashboard/session/conv-1/changes?refresh=1'],
    ['one file', '/api/dashboard/session/conv-1/changes/file?repo=acme%2Fweb&path=src%2Fa.ts'],
    ['a node file', '/api/dashboard/session/conv-1/changes/node-file?path=repo%2Fa.txt'],
  ])('%s: 409 "노드 카드에서는 아직 지원 안 함", nothing of this host read', async (_what, url) => {
    routes.setCodeChangesSessionOf((cid) => (cid === 'conv-1' ? NODE_CARD : undefined));
    const res = await web.injectWebServer({ method: 'GET', url, headers: AUTH_HEADER });
    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.code).toBe('node_card_unsupported');
    expect(body.error).toContain('노드 카드에서는 아직 지원 안 함');
    expect(refresher).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('any other card: answered as before (the refresh asked for, the store read)', async () => {
    routes.setCodeChangesSessionOf((cid) => (cid === 'conv-1' ? { conversationId: 'conv-1' } : undefined));
    const res = await web.injectWebServer({
      method: 'GET',
      url: '/api/dashboard/session/conv-1/changes?refresh=1',
      headers: AUTH_HEADER,
    });
    expect(res.statusCode).toBe(200);
    expect(refresher).toHaveBeenCalledWith('conv-1');
    expect(read).toHaveBeenCalled();
  });

  // Review R2 of #1553: a node card closed (terminated) or archived is still a node card — its checkouts were never
  // here, and nothing of this host answers for them after the close either.
  it.each([
    ['live', { live: true, terminated: false, archived: false }],
    ['terminated, not yet archived', { live: true, terminated: true, archived: false }],
    ['archived (no live session)', { live: false, terminated: false, archived: true }],
  ])('a node card %s: 409, nothing of this host read', async (_what, state) => {
    const card = { conversationId: 'conv-1', nodePlacement: NODE_CARD.nodePlacement, terminated: state.terminated };
    routes.setCodeChangesSessionOf(
      routes.conversationCardFinder({
        sessions: () => (state.live ? [['work:C1:1.1', card]] : []),
        sessionKeyOf: (channel, thread) => `work:${channel}:${thread}`,
        archiveOf: (key, conversationId) =>
          state.archived && key === 'work:C1:1.1' && conversationId === 'conv-1'
            ? { conversationId: 'conv-1', nodePlacement: NODE_CARD.nodePlacement }
            : null,
      }),
    );
    const res = await web.injectWebServer({
      method: 'GET',
      url: '/api/dashboard/session/conv-1/changes?refresh=1',
      headers: AUTH_HEADER,
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('node_card_unsupported');
    expect(refresher).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('an archive of another conversation under the same thread, or a plain card’s, answers as before', async () => {
    routes.setCodeChangesSessionOf(
      routes.conversationCardFinder({
        sessions: () => [['work:C1:1.1', { conversationId: 'conv-1' }]],
        sessionKeyOf: (channel, thread) => `work:${channel}:${thread}`,
        archiveOf: (_key, conversationId) =>
          conversationId === 'conv-0' ? { conversationId: 'conv-0', nodePlacement: NODE_CARD.nodePlacement } : null,
      }),
    );
    const res = await web.injectWebServer({
      method: 'GET',
      url: '/api/dashboard/session/conv-1/changes',
      headers: AUTH_HEADER,
    });
    expect(res.statusCode).toBe(200);
  });

  // Review R3 of #1553: the store keeps every archive of a thread's key. A node card's conversation closed, then another
  // conversation of the same thread closed after it — the thread's newest archive is the other one's. The node card is
  // still found by its own conversation id: its routes answer 409 and read nothing of this host; the other conversation
  // is answered as before.
  describe('two conversations of one thread, both closed (a node card’s first, a plain card’s after it)', () => {
    async function withArchives(): Promise<void> {
      const { SessionArchiveStore } =
        await vi.importActual<typeof import('../../session-archive')>('../../session-archive');
      const store = new SessionArchiveStore(path.join(paths.dataDir, 'archives'));
      const base = { ownerId: 'U_OWNER', channelId: 'C1', threadTs: '1.1', lastActivity: new Date(0) };
      const now = vi.spyOn(Date, 'now');
      try {
        now.mockReturnValue(1_700_000_000_000);
        store.archive(
          { ...base, conversationId: 'conv-a', nodePlacement: NODE_CARD.nodePlacement } as any,
          'work:C1:1.1',
          'terminated',
        );
        now.mockReturnValue(1_700_000_001_000);
        store.archive({ ...base, conversationId: 'conv-b' } as any, 'work:C1:1.1', 'terminated');
      } finally {
        now.mockRestore();
      }
      routes.setCodeChangesSessionOf(
        routes.conversationCardFinder({
          sessions: () => [],
          sessionKeyOf: (channel, thread) => `work:${channel}:${thread}`,
          archiveOf: (sessionKey, conversationId) => store.latestOfConversation(sessionKey, conversationId),
        }),
      );
    }

    it.each([
      ['the list', '/api/dashboard/session/conv-a/changes?refresh=1'],
      ['one file', '/api/dashboard/session/conv-a/changes/file?repo=acme%2Fweb&path=src%2Fa.ts'],
    ])('the node card’s %s: 409, nothing of this host read', async (_what, url) => {
      await withArchives();
      const res = await web.injectWebServer({ method: 'GET', url, headers: AUTH_HEADER });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('node_card_unsupported');
      expect(refresher).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });

    it('the plain card’s list: answered as before (the refresh asked for, the store read)', async () => {
      await withArchives();
      const res = await web.injectWebServer({
        method: 'GET',
        url: '/api/dashboard/session/conv-b/changes?refresh=1',
        headers: AUTH_HEADER,
      });
      expect(res.statusCode).toBe(200);
      expect(refresher).toHaveBeenCalledWith('conv-b');
      expect(read).toHaveBeenCalled();
    });
  });
});
