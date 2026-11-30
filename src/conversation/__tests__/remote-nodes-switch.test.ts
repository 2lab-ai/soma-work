/**
 * The registration switch on the real web server (#1529, .prd/42 §7 V2.6): `remoteNodes.registration` off (the
 * default) means the remote-node routes do not exist — every one is 404, the WebSocket endpoints included — and the
 * settings page has no 노드 tab. On, they exist behind the dashboard's own sign-in and CSRF.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

// Which remote-node modules a test loaded: off, none may be (review R1 — the import itself is what the switch guards,
// not only the registration).
const loaded = vi.hoisted(() => new Set<string>());
vi.mock('../../remote-node/routes', async (importOriginal) => {
  loaded.add('routes');
  return importOriginal();
});
vi.mock('../../remote-node/services', async (importOriginal) => {
  loaded.add('services');
  return importOriginal();
});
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
  getArchiveStore: () => ({ listRecent: () => [] }),
}));

type WebServer = typeof import('../web-server');
let web: WebServer;

async function start(registration: boolean): Promise<void> {
  vi.resetModules();
  loaded.clear();
  const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
  setRemoteNodesConfig(
    registration ? { registration: true, publicUrl: 'https://soma.example.com' } : { registration: false },
  );
  web = await import('../web-server');
  await web.startWebServer({ listen: false });
}

afterEach(async () => {
  await web?.stopWebServer();
  const { setRemoteNodesConfig } = await import('../../remote-nodes-config');
  setRemoteNodesConfig({ registration: false });
});

async function signIn(slackUserId: string) {
  const { issueSlackToken } = await import('../oauth');
  const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
  const sso = await web.injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
  const cookie = String(sso.headers['set-cookie']).split(';')[0];
  const me = JSON.parse((await web.injectWebServer({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
  return { cookie, csrf: me.csrfToken as string };
}

describe('registration off (the default)', () => {
  beforeEach(async () => start(false), 60_000);

  it('every remote-node route is 404', async () => {
    const { cookie, csrf } = await signIn('U_ALICE');
    const cases: Array<[string, string, Record<string, string>?, string?]> = [
      ['GET', '/agent/install.sh'],
      ['GET', `/agent/bundle/${'a'.repeat(64)}.mjs`],
      ['POST', '/api/agent/register', { 'content-type': 'application/json' }, '{"token":"swreg_x"}'],
      ['GET', '/api/remote-nodes', { cookie }],
      ['DELETE', '/api/remote-nodes/node_0123456789abcdef', { cookie, 'x-csrf-token': csrf }],
      ['GET', '/agent/connect'],
      ['GET', '/agent/channel/ch_abc'],
    ];
    for (const [method, url, headers, payload] of cases) {
      const res = await web.injectWebServer({ method: method as 'GET', url, headers, payload });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('the WebSocket endpoints do not upgrade', async () => {
    await expect(web.injectWebServerWS('/agent/connect')).rejects.toThrow(/404/);
    await expect(
      web.injectWebServerWS('/agent/channel/ch_abc', { headers: { authorization: 'Bearer x' } }),
    ).rejects.toThrow(/404/);
  });

  it('no remote-node module is loaded at all', async () => {
    const { cookie } = await signIn('U_ALICE');
    await web.injectWebServer({ method: 'GET', url: '/dashboard/settings', headers: { cookie } });
    await web.injectWebServer({ method: 'GET', url: '/agent/install.sh' });
    expect([...loaded]).toEqual([]);
  });

  it('the settings page has no 노드 tab', async () => {
    const { cookie } = await signIn('U_ALICE');
    const page = await web.injectWebServer({ method: 'GET', url: '/dashboard/settings', headers: { cookie } });
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain('data-tab="nodes"');
    expect(page.body).not.toContain('"id":"nodes"');
  });
});

describe('registration on', () => {
  beforeEach(async () => start(true), 60_000);

  it('the routes exist (and the modules behind them were loaded)', async () => {
    expect([...loaded].sort()).toEqual(['routes', 'services']);
    const script = await web.injectWebServer({ method: 'GET', url: '/agent/install.sh' });
    expect(script.statusCode).not.toBe(404); // 200, or 503 on a tree that has not built the agent bundle
    const register = await web.injectWebServer({
      method: 'POST',
      url: '/api/agent/register',
      headers: { 'content-type': 'application/json' },
      payload: '{"token":"swreg_x"}',
    });
    expect(register.statusCode).toBe(400);
  });

  it('the node list needs the dashboard sign-in; a delete needs the dashboard CSRF token', async () => {
    expect((await web.injectWebServer({ method: 'GET', url: '/api/remote-nodes' })).statusCode).toBe(401);
    const { cookie, csrf } = await signIn('U_ALICE');
    const list = await web.injectWebServer({ method: 'GET', url: '/api/remote-nodes', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.body)).toMatchObject({ nodes: [], all: false });

    const { getRemoteNodeServices } = await import('../../remote-node/services');
    const node = getRemoteNodeServices().registry.add({
      owner: 'U_ALICE',
      name: 'alice-mbp',
      os: 'darwin',
      arch: 'arm64',
      cores: 8,
      memBytes: 1,
      workRoot: '/Users/alice/soma-work',
      publicKey: (await import('@soma/remote-node/node-auth')).generateNodeKeyPair().publicKey,
    });
    const noCsrf = await web.injectWebServer({
      method: 'DELETE',
      url: `/api/remote-nodes/${node.id}`,
      headers: { cookie },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(getRemoteNodeServices().registry.get(node.id)?.revokedAt).toBeUndefined();
    const ok = await web.injectWebServer({
      method: 'DELETE',
      url: `/api/remote-nodes/${node.id}`,
      headers: { cookie, 'x-csrf-token': csrf },
    });
    expect(ok.statusCode).toBe(200);
    expect(getRemoteNodeServices().registry.get(node.id)?.revokedAt).toEqual(expect.any(String));
  });

  it('the settings page lists the 노드 tab, for everyone (not admin-only)', async () => {
    const { cookie } = await signIn('U_ALICE');
    const page = await web.injectWebServer({ method: 'GET', url: '/dashboard/settings', headers: { cookie } });
    expect(page.body).toContain('data-tab="nodes"');
    const tabs = JSON.parse(page.body.match(/id="settings-tabs-data" data-i18n>([^<]*)</)?.[1] ?? '[]');
    expect(tabs.find((t: { id: string }) => t.id === 'nodes')).toEqual({ id: 'nodes', label: '노드', icon: 'agent' });
  });
});
