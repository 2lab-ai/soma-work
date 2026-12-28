/**
 * .prd/26 §4.1 · A6 — the code changes API: whoever may see the card reads it, the list without patches, one file's layers.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeChangesDoc } from '../../code-changes/types';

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
vi.mock('../../admin-utils', () => ({ isAdminUser: (id: string) => id === 'U_ADMIN' }));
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
function userCookie(sub: string): string {
  const token = jwt.sign({ sub, email: `${sub}@x`, name: sub, provider: 'slack' }, VIEWER_TOKEN, { expiresIn: 3600 });
  return `soma_dash_token=${encodeURIComponent(token)}`;
}
const CONVERSATION = {
  id: 'conv-1',
  ownerId: 'U_OWNER',
  ownerName: 'Owner',
  title: 'W',
  workflow: 'default',
  createdAt: 1,
  updatedAt: 2,
  turns: [],
};

const DOC: CodeChangesDoc = {
  version: 1,
  conversationId: 'conv-1',
  owner: { id: 'U_OWNER', name: 'Owner' },
  updatedAt: 42,
  checkouts: [
    {
      id: 'c1',
      repo: 'acme/web',
      dir: 'web',
      branch: 'feat/x',
      uncommitted: {
        files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-x\n+y' }],
        additions: 1,
        deletions: 1,
      },
      committed: { files: [], additions: 0, deletions: 0, commits: [] },
    },
  ],
  prs: [],
  counted: { commits: ['abc'] },
};

describe('code changes API', () => {
  let web: typeof import('../web-server');
  let routes: typeof import('../code-changes-routes');

  beforeEach(async () => {
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-cc-route-'));
    web = await import('../web-server');
    routes = await import('../code-changes-routes');
    const { getConversation } = await import('../recorder');
    (getConversation as any).mockImplementation(async (id: string) => (id === 'conv-1' ? CONVERSATION : null));
    const { getCodeChangesStore } = await import('../../code-changes/store');
    getCodeChangesStore().write(JSON.parse(JSON.stringify(DOC)));
    await web.startWebServer({ listen: false });
  });

  afterEach(async () => {
    routes.setCodeChangesRefresher(undefined);
    routes.setCodeChangesCollecting(undefined);
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  const get = (url: string, headers: Record<string, string> = AUTH_HEADER) =>
    web.injectWebServer({ method: 'GET', url, headers });

  it('401 without credentials, 404 for an unknown conversation; another signed-in user reads a public task (A6)', async () => {
    expect((await get('/api/dashboard/session/conv-1/changes', {})).statusCode).toBe(401);
    expect((await get('/api/dashboard/session/conv-nope/changes')).statusCode).toBe(404);
    // conv-1 has no Slack conversation: an old dashboard task, everyone's (task-visibility.ts).
    const refresher = vi.fn(async () => true);
    routes.setCodeChangesRefresher(refresher);
    const other = await get('/api/dashboard/session/conv-1/changes?refresh=1', { cookie: userCookie('U_OTHER') });
    expect(other.statusCode).toBe(200);
    expect(other.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(other.body).doc.updatedAt).toBe(42);
    expect(refresher).toHaveBeenCalledWith('conv-1');
    const file = await get('/api/dashboard/session/conv-1/changes/file?repo=acme/web&path=src/a.ts', {
      cookie: userCookie('U_OTHER'),
    });
    expect(file.statusCode).toBe(200);
    expect(JSON.parse(file.body).sources[0].file.patch).toBe('@@ -1 +1 @@\n-x\n+y');
  });

  it("who reads follows the card: a public channel's task anyone; a private channel's or a DM's its owner and admins", async () => {
    const { registerPublicChannel } = await import('../__fixtures__/public-channel');
    await registerPublicChannel('C_PUB');
    const { getConversation } = await import('../recorder');
    const where: Record<string, string> = { 'conv-1': 'C_PUB', 'conv-2': 'C_PRIV', 'conv-3': 'D_DM' };
    (getConversation as any).mockImplementation(async (id: string) =>
      where[id] ? { ...CONVERSATION, id, channelId: where[id] } : null,
    );
    const { getCodeChangesStore } = await import('../../code-changes/store');
    for (const id of ['conv-2', 'conv-3'])
      getCodeChangesStore().write({ ...JSON.parse(JSON.stringify(DOC)), conversationId: id });
    const refresher = vi.fn(async () => true);
    routes.setCodeChangesRefresher(refresher);
    const read = async (id: string, who: string) => ({
      list: (await get(`/api/dashboard/session/${id}/changes?refresh=1`, { cookie: userCookie(who) })).statusCode,
      file: (
        await get(`/api/dashboard/session/${id}/changes/file?repo=acme/web&path=src/a.ts`, { cookie: userCookie(who) })
      ).statusCode,
    });
    expect(await read('conv-1', 'U_OTHER')).toEqual({ list: 200, file: 200 });
    // As if the task did not exist — and the host is not asked to collect it.
    expect(await read('conv-2', 'U_OTHER')).toEqual({ list: 404, file: 404 });
    expect(await read('conv-3', 'U_OTHER')).toEqual({ list: 404, file: 404 });
    expect(refresher.mock.calls).toEqual([['conv-1']]);
    for (const who of ['U_OWNER', 'U_ADMIN']) {
      expect(await read('conv-2', who)).toEqual({ list: 200, file: 200 });
      expect(await read('conv-3', who)).toEqual({ list: 200, file: 200 });
    }
  });

  it('the routes check the card rule themselves, with no private-task gate in front of them', async () => {
    const { registerPublicChannel } = await import('../__fixtures__/public-channel');
    await registerPublicChannel('C_PUB');
    const { getConversation } = await import('../recorder');
    const where: Record<string, string> = { 'conv-1': 'C_PUB', 'conv-2': 'C_PRIV' };
    (getConversation as any).mockImplementation(async (id: string) =>
      where[id] ? { ...CONVERSATION, id, channelId: where[id] } : null,
    );
    const { getCodeChangesStore } = await import('../../code-changes/store');
    getCodeChangesStore().write({ ...JSON.parse(JSON.stringify(DOC)), conversationId: 'conv-2' });
    const Fastify = (await import('fastify')).default;
    const bare = Fastify();
    await routes.registerCodeChangesRoutes(bare, async (request) => {
      (request as any).authContext = { mode: 'oauth_jwt', userId: request.headers['x-user'], isAdmin: false };
    });
    const as = async (url: string, user: string) =>
      (await bare.inject({ method: 'GET', url, headers: { 'x-user': user } })).statusCode;
    const refresher = vi.fn(async () => true);
    routes.setCodeChangesRefresher(refresher);
    try {
      expect(await as('/api/dashboard/session/conv-1/changes', 'U_OTHER')).toBe(200);
      expect(await as('/api/dashboard/session/conv-2/changes', 'U_OTHER')).toBe(404);
      // A refresh from a reader who may not see the task is refused before the host is asked to collect.
      expect(await as('/api/dashboard/session/conv-2/changes?refresh=1', 'U_OTHER')).toBe(404);
      expect(refresher).not.toHaveBeenCalled();
      expect(await as('/api/dashboard/session/conv-2/changes/file?repo=acme/web&path=src/a.ts', 'U_OTHER')).toBe(404);
      expect(await as('/api/dashboard/session/conv-2/changes?refresh=1', 'U_OWNER')).toBe(200);
      expect(refresher.mock.calls).toEqual([['conv-2']]);
    } finally {
      await bare.close();
    }
  });

  it('the owner reads the list without patches; refresh=1 waits for the host and answers the new snapshot', async () => {
    const { getCodeChangesStore } = await import('../../code-changes/store');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The host's run writes a newer snapshot, and only then resolves.
    const refresher = vi.fn(async () => {
      await gate;
      getCodeChangesStore().write({ ...JSON.parse(JSON.stringify(DOC)), updatedAt: 424242 });
      return true;
    });
    routes.setCodeChangesRefresher(refresher);
    let answered = false;
    const pending = get('/api/dashboard/session/conv-1/changes?refresh=1', { cookie: userCookie('U_OWNER') }).then(
      (r) => {
        answered = true;
        return r;
      },
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(refresher).toHaveBeenCalledWith('conv-1');
    expect(answered).toBe(false);
    release();
    const res = await pending;
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.doc.updatedAt).toBe(424242);
    expect(body.live).toBe(true);
    expect(body.doc.checkouts[0].uncommitted.files[0]).toEqual({
      path: 'src/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
    });
    expect(res.body).not.toContain('@@');
    expect(body.doc.counted.commits).toEqual([]);
  });

  it('one file: every layer with its patch; 404 when no layer has it; 400 without repo/path', async () => {
    const res = await get('/api/dashboard/session/conv-1/changes/file?repo=acme%2Fweb&path=src%2Fa.ts');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.sources).toEqual([{ layer: 'uncommitted', label: 'web', file: DOC.checkouts[0].uncommitted.files[0] }]);
    expect((await get('/api/dashboard/session/conv-1/changes/file?repo=acme/web&path=nope.ts')).statusCode).toBe(404);
    expect((await get('/api/dashboard/session/conv-1/changes/file?repo=acme/web')).statusCode).toBe(400);
  });

  it('a conversation with no document answers doc: null', async () => {
    const { getConversation } = await import('../recorder');
    (getConversation as any).mockImplementation(async (id: string) =>
      id === 'conv-2' ? { ...CONVERSATION, id } : null,
    );
    const res = await get('/api/dashboard/session/conv-2/changes');
    expect(JSON.parse(res.body)).toEqual({ doc: null, live: false, progress: null, now: expect.any(Number) });
  });

  it('A1 (.prd/49) — refresh=start begins a collect and answers the stored list without waiting for it, 5 MB of patches or not', async () => {
    const { getCodeChangesStore } = await import('../../code-changes/store');
    const doc = JSON.parse(JSON.stringify(DOC)) as CodeChangesDoc;
    doc.checkouts[0].uncommitted.files = Array.from({ length: 50 }, (_, i) => ({
      path: `src/f${i}.ts`,
      status: 'modified' as const,
      additions: 1,
      deletions: 1,
      patch: `@@ -1 +1 @@\n-${'x'.repeat(100_000)}`,
    }));
    getCodeChangesStore().write(doc);
    const read = vi.spyOn(getCodeChangesStore(), 'read');
    // The collect never ends here: an answer that waited for it would not come.
    const run = {
      state: 'running' as const,
      startedAt: 1000,
      steps: [{ kind: 'pr' as const, target: '#12', startedAt: 1200 }],
    };
    const start = vi.fn(() => 'started' as const);
    routes.setCodeChangesCollecting({ start, progress: () => run });
    const waiting = vi.fn(async () => true);
    routes.setCodeChangesRefresher(waiting);
    const first = await get('/api/dashboard/session/conv-1/changes?refresh=start', { cookie: userCookie('U_OWNER') });
    expect(first.statusCode).toBe(200);
    const body = JSON.parse(first.body);
    expect(body).toMatchObject({ live: true, progress: run, now: expect.any(Number) });
    expect(body.doc.checkouts[0].uncommitted.files.length).toBe(50);
    expect(first.body).not.toContain('@@');
    expect(first.body.length).toBeLessThan(10_000);
    expect(start).toHaveBeenCalledWith('conv-1', { force: false });
    expect(waiting).not.toHaveBeenCalled();
    // The 5 MB are not parsed for an answer.
    await get('/api/dashboard/session/conv-1/changes?refresh=force', { cookie: userCookie('U_OWNER') });
    await get('/api/dashboard/session/conv-1/changes', { cookie: userCookie('U_OWNER') });
    expect(start).toHaveBeenLastCalledWith('conv-1', { force: true });
    expect(start).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
  });

  it('A4 (.prd/49) — the progress of a collect: its steps and this host’s clock; for whoever may read the changes, no one else', async () => {
    const run = {
      state: 'running' as const,
      startedAt: 1000,
      steps: [{ kind: 'pr' as const, target: '#12', startedAt: 1200 }],
    };
    const start = vi.fn(() => 'started' as const);
    routes.setCodeChangesCollecting({ start, progress: (id) => (id === 'conv-1' ? run : undefined) });
    const url = '/api/dashboard/session/conv-1/changes/progress';
    const res = await get(url, { cookie: userCookie('U_OWNER') });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toEqual({ progress: run, now: expect.any(Number) });
    expect((await get('/api/dashboard/session/nope/changes/progress')).statusCode).toBe(404);
    expect((await get(url, {})).statusCode).toBe(401);
    const { getConversation } = await import('../recorder');
    (getConversation as any).mockImplementation(async () => ({ ...CONVERSATION, channelId: 'D123' }));
    const other = await get(url, { cookie: userCookie('U_OTHER') });
    const list = await get('/api/dashboard/session/conv-1/changes', { cookie: userCookie('U_OTHER') });
    // Whatever the list answers this viewer for a private conversation, the progress does.
    expect(other.statusCode).toBe(list.statusCode);
    expect(other.statusCode).toBe(404);
    // And nothing is read for them.
    for (const refresh of ['start', 'force', '1']) {
      const asked = await get(`/api/dashboard/session/conv-1/changes?refresh=${refresh}`, {
        cookie: userCookie('U_OTHER'),
      });
      expect(asked.statusCode).toBe(404);
    }
    expect(start).not.toHaveBeenCalled();
  });
});
