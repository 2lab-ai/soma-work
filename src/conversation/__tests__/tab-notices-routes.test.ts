/**
 * .prd/49 §6 (#1723) — the routes behind the tab counts: per person, the work log's own rule for its errors (A13), a mark
 * only with the page's token, and a push to that person's other windows (D16).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPublicChannel } from '../__fixtures__/public-channel';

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
  getConversation: vi.fn(
    async (id: string) =>
      ({ pub: { id, ownerId: 'U_OWNER', channelId: 'C_PUB' }, priv: { id, ownerId: 'U_OWNER', channelId: 'D_DM' } })[
        id
      ] ?? null,
  ),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: vi.fn().mockReturnValue([]) }),
}));

const cookieOf = (sub: string) =>
  `soma_dash_token=${encodeURIComponent(jwt.sign({ sub, email: `${sub}@x`, name: sub, provider: 'slack' }, VIEWER_TOKEN, { expiresIn: 3600 }))}`;

describe('the routes behind the tab counts', () => {
  let web: typeof import('../web-server');
  let dashboard: typeof import('../dashboard');
  let notices: import('../tab-notices').TabNoticeStore;
  const sockets: Array<{ terminate(): void }> = [];

  beforeEach(async () => {
    vi.resetModules();
    paths.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-tab-notices-'));
    web = await import('../web-server');
    dashboard = await import('../dashboard');
    const tabs = await import('../tab-notices');
    notices = tabs.getTabNotices();
    // Wired the way src/index.ts wires it.
    tabs.setOnTabNoticesMoved(dashboard.broadcastTabNotices);
    await web.startWebServer({ listen: false });
    await registerPublicChannel('C_PUB');
  });
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await web.stopWebServer();
    fs.rmSync(paths.dataDir, { recursive: true, force: true });
  });

  const get = async (who: string, id = 'pub') => {
    const res = await web.injectWebServer({
      method: 'GET',
      url: `/api/dashboard/session/${id}/notices`,
      headers: { cookie: cookieOf(who) },
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const seen = async (who: string, payload: object, id = 'pub', token = true) => {
    const cookie = cookieOf(who);
    const me = await web.injectWebServer({ method: 'GET', url: '/auth/me', headers: { cookie } });
    const res = await web.injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${id}/notices/seen`,
      headers: {
        cookie,
        'content-type': 'application/json',
        ...(token ? { 'x-csrf-token': JSON.parse(me.body).csrfToken } : {}),
      },
      payload: JSON.stringify(payload),
    });
    return res.statusCode;
  };

  it('A12 · D16 — each person has their own count; a look is theirs', async () => {
    notices.errorLogged('pub', 7);
    notices.changesRead('pub', 1_000);
    const both = { log: { count: 1, upTo: 7 }, changes: { count: 1, upTo: 1_000 } };
    expect(await get('U_OWNER')).toEqual({ status: 200, body: both });
    expect(await get('U_ADMIN')).toEqual({ status: 200, body: both });
    expect(await seen('U_OWNER', { tab: 'log', upTo: 7 })).toBe(200);
    expect((await get('U_OWNER')).body).toEqual({ log: { count: 0, upTo: 7 }, changes: { count: 1, upTo: 1_000 } });
    expect((await get('U_ADMIN')).body).toEqual(both);
  });

  it('A13 — whoever may not read the work log gets no number of it, and cannot mark it', async () => {
    notices.errorLogged('pub', 7);
    expect((await get('U_OTHER')).body).toEqual({ changes: { count: 0, upTo: 0 } });
    expect(await seen('U_OTHER', { tab: 'log', upTo: 7 })).toBe(403);
    // The code changes are theirs to see on a public card, and a look at them is theirs too.
    notices.changesRead('pub', 1_000);
    expect((await get('U_OTHER')).body).toEqual({ changes: { count: 1, upTo: 1_000 } });
    expect(await seen('U_OTHER', { tab: 'changes', upTo: 1_000 })).toBe(200);
    expect((await get('U_OTHER')).body).toEqual({ changes: { count: 0, upTo: 1_000 } });
    expect((await get('U_OWNER')).body.changes.count).toBe(1);
    // A task they may not see does not exist for them.
    expect((await get('U_OTHER', 'priv')).status).toBe(404);
    expect(await seen('U_OTHER', { tab: 'changes', upTo: 0 }, 'priv')).toBe(404);
    expect((await get('U_OWNER', 'nope')).status).toBe(404);
    const anon = await web.injectWebServer({ method: 'GET', url: '/api/dashboard/session/pub/notices', headers: {} });
    expect(anon.statusCode).toBe(401);
  });

  it('whoever comes with the shared viewer token is one reader of their own', async () => {
    notices.errorLogged('pub', 7);
    const headers = { authorization: `Bearer ${VIEWER_TOKEN}` };
    const url = '/api/dashboard/session/pub/notices';
    const count = async () =>
      JSON.parse((await web.injectWebServer({ method: 'GET', url, headers })).body).log.count as number;
    expect(await count()).toBe(1);
    const res = await web.injectWebServer({
      method: 'POST',
      url: `${url}/seen`,
      headers: { ...headers, 'content-type': 'application/json' },
      payload: JSON.stringify({ tab: 'log', upTo: 7 }),
    });
    expect(res.statusCode).toBe(200);
    expect(await count()).toBe(0);
    // One address, another answer for each reader: nobody's cache keeps it.
    const read = await web.injectWebServer({ method: 'GET', url, headers });
    expect([res, read].map((r) => r.headers['cache-control'])).toEqual(['no-store', 'no-store']);
    // Not the owner's look, and the owner's is not theirs.
    expect((await get('U_OWNER')).body.log.count).toBe(1);
  });

  it('a mark needs the page’s token and a sound body', async () => {
    notices.errorLogged('pub', 7);
    expect(await seen('U_OWNER', { tab: 'log', upTo: 7 }, 'pub', false)).toBe(403);
    for (const bad of [{ tab: 'conv', upTo: 1 }, { tab: 'log' }, { tab: 'log', upTo: '7' }, { tab: 'log', upTo: -1 }])
      expect(await seen('U_OWNER', bad)).toBe(400);
    expect((await get('U_OWNER')).body.log.count).toBe(1);
  });

  it('an error tells whoever follows the conversation; a look tells that person’s windows alone', async () => {
    dashboard.setDashboardSessionAccessor(
      () =>
        new Map<string, any>([
          ['k', { conversationId: 'pub', ownerId: 'U_OWNER', channelId: 'C_PUB', threadTs: '1' }],
          ['p', { conversationId: 'priv', ownerId: 'U_OWNER', channelId: 'D_DM', threadTs: '1' }],
        ]),
    );
    const connect = async (who: string) => {
      const got: string[] = [];
      const headers = who === '@token' ? { authorization: `Bearer ${VIEWER_TOKEN}` } : { cookie: cookieOf(who) };
      const ws = await web.injectWebServerWS('/ws/dashboard', { headers }, (socket: any) => {
        socket.on('message', (data: unknown) => {
          const m = JSON.parse(String(data));
          if (m.type === 'tab_notices') got.push(m.conversationId);
        });
      });
      sockets.push(ws as never);
      return got;
    };
    const [phone, desk, admin, other] = await Promise.all(['U_OWNER', 'U_OWNER', 'U_ADMIN', 'U_OTHER'].map(connect));
    notices.errorLogged('pub', 7);
    await vi.waitFor(() => expect([phone, desk, admin]).toEqual([['pub'], ['pub'], ['pub']]));
    expect(await seen('U_OWNER', { tab: 'log', upTo: 7 })).toBe(200);
    await vi.waitFor(() =>
      expect([phone, desk]).toEqual([
        ['pub', 'pub'],
        ['pub', 'pub'],
      ]),
    );
    expect(admin).toEqual(['pub']);
    expect(other).toEqual([]);
    // The windows on the shared viewer token are one reader: a look in one tells the other, and nobody else.
    const [wall, wall2] = await Promise.all(['@token', '@token'].map(connect));
    notices.see('pub', '@token', 'log', 7);
    await vi.waitFor(() => expect([wall, wall2]).toEqual([['pub'], ['pub']]));
    expect([phone.length, desk.length, admin.length, other.length]).toEqual([2, 2, 1, 0]);
    notices.errorLogged('pub', 8);
    await vi.waitFor(() => expect([wall.length, wall2.length, admin.length]).toEqual([2, 2, 2]));
    // The code changes are for whoever may see the card: a failed read, and its end, reach them too.
    expect(other).toEqual([]);
    notices.changesRead('pub', 1_000);
    await vi.waitFor(() => expect([other.length, phone.length]).toEqual([1, 4]));
    notices.changesRead('pub', undefined);
    await vi.waitFor(() => expect(other).toHaveLength(2));
    notices.changesRead('priv', 1_000);
    notices.changesRead('pub', 2_000);
    await vi.waitFor(() => expect(admin).toEqual(['pub', 'pub', 'pub', 'pub', 'priv', 'pub']));
    expect(other).toEqual(['pub', 'pub', 'pub']);
  });

  it('a look the server cannot keep is refused: the count stays, here and in the other windows', async () => {
    notices.errorLogged('pub', 7);
    const dir = path.join(paths.dataDir, 'tab-notices');
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, 'a file where the folder was');
    expect(await seen('U_OWNER', { tab: 'log', upTo: 7 })).toBe(500);
    expect((await get('U_OWNER')).body.log.count).toBe(1);
  });
});
