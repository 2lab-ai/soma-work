/**
 * A node card's 변경점 tab (#1533 → RN-7 #1538, R9 · R21, V7.1). Its checkouts are on its node: the main side reads them
 * there (the collect, `code-changes/service.ts`) into the same document a main card has, and the list and one file's
 * layers answer from it as for any card — whoever may see the card. A refresh asks the node for a fresh read only for
 * the card's owner or an admin; when the node is offline the answer says so (`node.offline`, "노드 오프라인") with the
 * last read. A file of the card's folder as it is on the node (`changes/node-file?path=`) is for the owner and admins
 * only, inside the card's folder only — offline is 503 "노드 오프라인", a refusal is 422 with the node's reason.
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
    jwtSecret: 'test-jwt-secret',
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
const PLACEMENT = { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' };
const NODE_CARD = { conversationId: 'conv-1', ownerId: 'U_OWNER', nodePlacement: PLACEMENT };
const DOC = {
  version: 1,
  conversationId: 'conv-1',
  owner: { id: 'U_OWNER', name: 'o' },
  updatedAt: 9,
  checkouts: [
    {
      id: '0123456789',
      repo: 'acme/web',
      dir: 'repo',
      uncommitted: {
        files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b\n' }],
        additions: 1,
        deletions: 1,
      },
      committed: { files: [], additions: 0, deletions: 0, commits: [] },
    },
  ],
  prs: [],
  counted: { commits: [] },
};

describe('code changes API — a node card (RN-7)', () => {
  let web: typeof import('../web-server');
  let routes: typeof import('../code-changes-routes');
  let placement: typeof import('../../agent-runtime/node-placement');
  const refresher = vi.fn(async (): Promise<boolean | 'node-offline' | 'node-unsupported'> => true);
  const nodeFiles = vi.fn(async (_card: unknown, _path: string): Promise<Buffer> => Buffer.from('one\nTWO\n'));

  beforeEach(async () => {
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-cc-node-'));
    web = await import('../web-server');
    routes = await import('../code-changes-routes');
    placement = await import('../../agent-runtime/node-placement');
    const { getConversation } = await import('../recorder');
    (getConversation as any).mockImplementation(async (id: string) =>
      id === 'conv-1' || id === 'conv-a' || id === 'conv-b' ? { ...CONVERSATION, id } : null,
    );
    const { getCodeChangesStore } = await import('../../code-changes/store');
    getCodeChangesStore().write(DOC as any);
    routes.setCodeChangesRefresher(refresher);
    routes.setCodeChangesNodeFiles(nodeFiles);
    routes.setCodeChangesSessionOf((cid) => (cid === 'conv-1' ? NODE_CARD : undefined));
    refresher.mockReset();
    refresher.mockImplementation(async () => true);
    nodeFiles.mockReset();
    nodeFiles.mockImplementation(async () => Buffer.from('one\nTWO\n'));
    await web.startWebServer({ listen: false });
    // A public channel's task: whoever is signed in sees the card (task-visibility.ts) — the stranger of these tests.
    const { registerPublicChannel } = await import('../__fixtures__/public-channel');
    await registerPublicChannel('C1');
    // Loading the web server takes long on a busy host.
  }, 60_000);

  afterEach(async () => {
    routes.setCodeChangesRefresher(undefined);
    routes.setCodeChangesCollecting(undefined);
    routes.setCodeChangesSessionOf(undefined);
    routes.setCodeChangesNodeFiles(undefined);
    routes.setCodeChangesNodeSupport(undefined);
    delete process.env.ADMIN_USERS;
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  async function signIn(userId: string): Promise<Record<string, string>> {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId: userId, email: `${userId}@slack.local`, name: userId });
    const sso = await web.injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const setCookie = sso.headers['set-cookie'];
    return { cookie: (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0] };
  }
  const get = (url: string, headers: Record<string, string>) => web.injectWebServer({ method: 'GET', url, headers });

  it('the list: the node card’s document, as any card’s — no 409 any more', async () => {
    const res = await get('/api/dashboard/session/conv-1/changes', await signIn('U_STRANGER'));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.doc.checkouts[0].uncommitted.files[0]).toMatchObject({ path: 'src/a.ts', additions: 1 });
    // The list carries no patch, as for any card.
    expect(body.doc.checkouts[0].uncommitted.files[0].patch).toBeUndefined();
    expect(body.node).toEqual({ files: false });
  });

  it('one file’s layers: from the document, as any card’s', async () => {
    const res = await get(
      '/api/dashboard/session/conv-1/changes/file?repo=acme%2Fweb&path=src%2Fa.ts',
      await signIn('U_STRANGER'),
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).sources[0].file.patch).toContain('+b');
  });

  it('a refresh asks the node only for the owner or an admin; anyone else gets the last read', async () => {
    const stranger = await get('/api/dashboard/session/conv-1/changes?refresh=1', await signIn('U_STRANGER'));
    expect(stranger.statusCode).toBe(200);
    expect(refresher).not.toHaveBeenCalled();
    expect(JSON.parse(stranger.body).live).toBe(false);
    const owner = await get('/api/dashboard/session/conv-1/changes?refresh=1', await signIn('U_OWNER'));
    expect(refresher).toHaveBeenCalledWith('conv-1');
    expect(JSON.parse(owner.body)).toMatchObject({ live: true, node: { files: true } });
    refresher.mockClear();
    await get('/api/dashboard/session/conv-1/changes?refresh=1', AUTH_HEADER);
    expect(refresher).toHaveBeenCalledWith('conv-1');
  });

  it('what the read is doing names the node’s folders: the owner’s and the admins’ to see, and to start', async () => {
    const run = {
      state: 'running' as const,
      startedAt: 1000,
      steps: [{ kind: 'checkout' as const, target: 'secret-folder', startedAt: 1000 }],
    };
    const start = vi.fn(() => 'started' as const);
    routes.setCodeChangesCollecting({ start, progress: () => run });
    const stranger = await signIn('U_STRANGER');
    for (const url of ['changes?refresh=start', 'changes', 'changes/progress']) {
      const res = await get(`/api/dashboard/session/conv-1/${url}`, stranger);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).progress).toBeNull();
      expect(res.body).not.toContain('secret-folder');
    }
    expect(start).not.toHaveBeenCalled();
    const owner = await signIn('U_OWNER');
    for (const url of ['changes?refresh=start', 'changes', 'changes/progress'])
      expect(JSON.parse((await get(`/api/dashboard/session/conv-1/${url}`, owner)).body).progress).toEqual(run);
    expect(start).toHaveBeenCalledWith('conv-1', { force: false });
    // An admin, as the owner.
    start.mockClear();
    const admin = JSON.parse((await get('/api/dashboard/session/conv-1/changes?refresh=force', AUTH_HEADER)).body);
    expect(admin).toMatchObject({ live: true, progress: run });
    expect(start).toHaveBeenCalledWith('conv-1', { force: true });
  });

  it('an offline node: the last read, and the answer says "노드 오프라인"', async () => {
    refresher.mockImplementation(async () => 'node-offline');
    const res = await get('/api/dashboard/session/conv-1/changes?refresh=1', await signIn('U_OWNER'));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.live).toBe(false);
    expect(body.node).toEqual({ files: true, offline: true, note: '노드 오프라인' });
    expect(body.doc.checkouts).toHaveLength(1);
  });

  it('review R1 of #1611 (F1): a node whose agent predates the reads — 409 node_card_unsupported, as before RN-7', async () => {
    refresher.mockImplementation(async () => 'node-unsupported');
    const owner = await signIn('U_OWNER');
    const list = await get('/api/dashboard/session/conv-1/changes?refresh=1', owner);
    expect(list.statusCode).toBe(409);
    expect(JSON.parse(list.body)).toEqual({
      code: 'node_card_unsupported',
      error: '노드 카드에서는 아직 지원 안 함 — 코드 변경 · PR 연결 · 파일 보기 (RN-7)',
    });
    nodeFiles.mockImplementation(async () => {
      throw new placement.NodeReadsUnsupportedError();
    });
    const file = await get('/api/dashboard/session/conv-1/changes/node-file?path=repo%2Fa.txt', owner);
    expect(file.statusCode).toBe(409);
    expect(JSON.parse(file.body).code).toBe('node_card_unsupported');
  });

  it('review R2 of #1611 (G4): a node whose agent predates the reads, by its stored hello — 409 to anyone who sees the card, nothing asked', async () => {
    const asked: unknown[] = [];
    routes.setCodeChangesNodeSupport((card) => {
      asked.push(card);
      return false;
    });
    const stranger = await signIn('U_STRANGER');
    for (const url of [
      '/api/dashboard/session/conv-1/changes',
      '/api/dashboard/session/conv-1/changes/file?repo=acme%2Fweb&path=src%2Fa.ts',
    ]) {
      const res = await get(url, stranger);
      expect(res.statusCode, url).toBe(409);
      expect(JSON.parse(res.body)).toEqual({
        code: 'node_card_unsupported',
        error: '노드 카드에서는 아직 지원 안 함 — 코드 변경 · PR 연결 · 파일 보기 (RN-7)',
      });
    }
    expect(asked.length).toBeGreaterThan(0);
    expect(refresher).not.toHaveBeenCalled();
    expect(nodeFiles).not.toHaveBeenCalled();
    // One that answers reads: as before.
    routes.setCodeChangesNodeSupport(() => true);
    expect((await get('/api/dashboard/session/conv-1/changes', stranger)).statusCode).toBe(200);
  });

  describe('a file of the card’s folder, from the node (owner and admins)', () => {
    const url = (p: string) => `/api/dashboard/session/conv-1/changes/node-file?path=${encodeURIComponent(p)}`;

    it('the owner and an admin read its content; the node is asked for that path of that card', async () => {
      const res = await get(url('repo/a.txt'), await signIn('U_OWNER'));
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ path: 'repo/a.txt', size: 8, text: 'one\nTWO\n' });
      expect(nodeFiles).toHaveBeenCalledWith(expect.objectContaining({ nodePlacement: PLACEMENT }), 'repo/a.txt');
      process.env.ADMIN_USERS = 'U_ADMIN';
      (await import('../../admin-utils')).resetAdminUsersCache();
      expect((await get(url('repo/a.txt'), await signIn('U_ADMIN'))).statusCode).toBe(200);
    });

    it('a binary file is said to be one, not shown', async () => {
      nodeFiles.mockImplementation(async () => Buffer.from([0, 1, 2, 0, 255]));
      const res = await get(url('img.bin'), await signIn('U_OWNER'));
      expect(JSON.parse(res.body)).toEqual({ path: 'img.bin', size: 5, binary: true });
    });

    it('anyone else who sees the card: 403, the node not asked', async () => {
      const res = await get(url('repo/a.txt'), await signIn('U_STRANGER'));
      expect(res.statusCode).toBe(403);
      expect(nodeFiles).not.toHaveBeenCalled();
    });

    it('a path out of the card’s folder: 400, the node not asked', async () => {
      const owner = await signIn('U_OWNER');
      for (const p of ['../s2/secret', '/etc/passwd', 'a/../../b', '']) {
        expect((await get(url(p), owner)).statusCode, p).toBe(400);
      }
      expect(nodeFiles).not.toHaveBeenCalled();
    });

    it('offline: 503 "노드 오프라인"; the node refuses: 422 with its reason', async () => {
      const owner = await signIn('U_OWNER');
      nodeFiles.mockImplementation(async () => {
        throw new placement.NodeOfflineError();
      });
      const offline = await get(url('repo/a.txt'), owner);
      expect(offline.statusCode).toBe(503);
      expect(JSON.parse(offline.body)).toEqual({ error: '노드 오프라인', code: 'node_offline' });
      nodeFiles.mockImplementation(async () => {
        throw new placement.NodeReadRefusedError('not a regular file');
      });
      const refused = await get(url('repo'), owner);
      expect(refused.statusCode).toBe(422);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'node_read_refused', error: 'not a regular file' });
    });

    it('a main card has no node files: 404', async () => {
      routes.setCodeChangesSessionOf((cid) => (cid === 'conv-1' ? { conversationId: 'conv-1' } : undefined));
      const res = await get(url('repo/a.txt'), AUTH_HEADER);
      expect(res.statusCode).toBe(404);
      expect(nodeFiles).not.toHaveBeenCalled();
    });
  });

  it('any other card: answered as before (the refresh asked for, the store read), no node field', async () => {
    routes.setCodeChangesSessionOf((cid) => (cid === 'conv-1' ? { conversationId: 'conv-1' } : undefined));
    const res = await get('/api/dashboard/session/conv-1/changes?refresh=1', AUTH_HEADER);
    expect(res.statusCode).toBe(200);
    expect(refresher).toHaveBeenCalledWith('conv-1');
    expect(JSON.parse(res.body).node).toBeUndefined();
  });

  // Review R2 of #1553: a node card closed (terminated) or archived is still a node card — its last read is answered,
  // and no refresh reaches a node for a card that is not live (the service has no live session to collect).
  it.each([
    ['terminated, not yet archived', { live: true, terminated: true, archived: false }],
    ['archived (no live session)', { live: false, terminated: false, archived: true }],
  ])('a node card %s: its stored document, still a node card', async (_what, state) => {
    const card = { ...NODE_CARD, terminated: state.terminated };
    routes.setCodeChangesSessionOf(
      routes.conversationCardFinder({
        sessions: () => (state.live ? [['work:C1:1.1', card]] : []),
        sessionKeyOf: (channel, thread) => `work:${channel}:${thread}`,
        archiveOf: (key, conversationId) =>
          state.archived && key === 'work:C1:1.1' && conversationId === 'conv-1' ? NODE_CARD : null,
      }),
    );
    const res = await get('/api/dashboard/session/conv-1/changes', AUTH_HEADER);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ node: { files: true }, doc: { conversationId: 'conv-1' } });
  });
});
