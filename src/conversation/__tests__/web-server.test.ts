import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock config before importing web-server
const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: '',
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({
  config: mockConfig,
}));

vi.mock('../../env-paths', () => ({
  IS_DEV: true,
  DATA_DIR: '/tmp/test-data',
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

describe('ConversationWebServer Authentication', () => {
  let server: any;

  beforeEach(() => {
    vi.resetModules();
    mockConfig.conversation.viewerToken = '';
    mockConfig.oauth.jwtSecret = '';
  });

  afterEach(async () => {
    if (server) {
      const { stopWebServer } = await import('../web-server');
      await stopWebServer();
      server = null;
    }
  });

  describe('when CONVERSATION_VIEWER_TOKEN is not set', () => {
    async function boot() {
      const web = await import('../web-server');
      await web.startWebServer({ listen: false });
      server = true;
      return web.injectWebServer;
    }

    it('nobody is an admin by default: the API is 401 and a page goes to the login page', async () => {
      const inject = await boot();
      for (const headers of [{}, { authorization: 'Bearer ' }, { 'x-admin-mode': 'on' }]) {
        expect((await inject({ method: 'GET', url: '/api/conversations', headers })).statusCode).toBe(401);
      }
      const page = await inject({ method: 'GET', url: '/dashboard', headers: { accept: 'text/html' } });
      expect(page.statusCode).toBe(302);
      expect(page.headers.location).toBe('/login');
    });

    it('a sign-in cookie that does not decode is no sign-in, not an error', async () => {
      const inject = await boot();
      const { sessionCookieName } = await import('../oauth');
      const cookie = `${sessionCookieName()}=%E0%A4%A`;
      const get = (url: string, accept = 'application/json') =>
        inject({ method: 'GET', url, headers: { cookie, accept } }).then((r: { statusCode: number }) => r.statusCode);
      expect(await get('/api/conversations')).toBe(401);
      expect(await get('/auth/me')).toBe(401);
      expect(await get('/dashboard', 'text/html')).toBe(302);
      expect(await get('/login', 'text/html')).toBe(200);
    });

    it('the board’s live updates need a sign-in too', async () => {
      const inject = await boot();
      const { injectWebServerWS } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      const first = (headers: Record<string, string>) =>
        new Promise<unknown>((resolve, reject) => {
          injectWebServerWS('/ws/dashboard', { headers }, (ws) => {
            ws.on('message', (data) => resolve(JSON.parse(String(data))));
          }).catch(reject);
        });
      await expect(first({})).rejects.toThrow('Unexpected server response');
      const token = issueSlackToken({ slackUserId: 'U_OTHER', email: 'a@x.com', name: 'A' });
      const login = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      expect(await first({ cookie })).toMatchObject({ type: 'hello' });
      const { wsAuthDeadline } = await import('../dashboard');
      expect(wsAuthDeadline('oauth_jwt', cookie)).toBeGreaterThan(Date.now());
    });

    it('the Slack `dashboard` link signs in with no login configured, as an admin only when ADMIN_USERS says so', async () => {
      const inject = await boot();
      const { issueSlackToken } = await import('../oauth');
      const { resetAdminUsersCache } = await import('../../admin-utils');
      vi.stubEnv('ADMIN_USERS', 'U_ADMIN');
      resetAdminUsersCache();
      const isAdmin = async (slackUserId: string) => {
        const token = issueSlackToken({ slackUserId, email: 'a@x.com', name: 'A' });
        const login = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
        const cookie = String(login.headers['set-cookie']).split(';')[0];
        expect((await inject({ method: 'GET', url: '/api/conversations', headers: { cookie } })).statusCode).toBe(200);
        const me = await inject({ method: 'GET', url: '/auth/me', headers: { cookie } });
        return (JSON.parse(me.body) as { isAdmin: boolean }).isAdmin;
      };
      try {
        expect(await isAdmin('U_OTHER')).toBe(false);
        expect(await isAdmin('U_ADMIN')).toBe(true);
        // No admin named is nobody, not everybody.
        vi.stubEnv('ADMIN_USERS', '');
        resetAdminUsersCache();
        expect(await isAdmin('U_ADMIN')).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        resetAdminUsersCache();
      }
    });

    it('should allow unauthenticated access to /health', async () => {
      mockConfig.conversation.viewerToken = '';

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({
        method: 'GET',
        url: '/health',
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body) as any;
      expect(data.status).toBe('ok');
    });
  });

  describe('when CONVERSATION_VIEWER_TOKEN is set', () => {
    const TEST_TOKEN = 'test-secret-token-12345';

    it('should reject requests without Authorization header', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({
        method: 'GET',
        url: '/api/conversations',
      });

      expect(response.statusCode).toBe(401);
      const data = JSON.parse(response.body) as any;
      expect(data.error).toBe('Unauthorized');
    });

    it('should reject requests with invalid token', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({
        method: 'GET',
        url: '/api/conversations',
        headers: { Authorization: 'Bearer wrong-token' },
      });

      expect(response.statusCode).toBe(401);
    });

    it('should accept requests with valid Bearer token', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({
        method: 'GET',
        url: '/api/conversations',
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });

      expect(response.statusCode).toBe(200);
    });

    it('should accept requests with raw token (no Bearer prefix)', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({
        method: 'GET',
        url: '/api/conversations',
        headers: { Authorization: TEST_TOKEN },
      });

      expect(response.statusCode).toBe(200);
    });

    it('should NOT require auth for /health endpoint', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({
        method: 'GET',
        url: '/health',
      });

      expect(response.statusCode).toBe(200);
    });

    it('should require auth for HTML conversation list', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      // Without token — HTML routes redirect to /login
      const noAuthResponse = await injectWebServer({
        method: 'GET',
        url: '/conversations',
      });
      expect(noAuthResponse.statusCode).toBe(302);
      expect(noAuthResponse.headers.location).toBe('/login');

      // With token
      const authResponse = await injectWebServer({
        method: 'GET',
        url: '/conversations',
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(authResponse.statusCode).toBe(200);
    });

    it('M-08: one conversation is drawn with the list beside it; a list that fails to load leaves it alone', async () => {
      mockConfig.conversation.viewerToken = TEST_TOKEN;
      const recorder = await import('../recorder');
      const viewer = await import('../viewer');
      const record = { id: 'c1', ownerId: 'U1', ownerName: 'Z', turns: [] };
      vi.mocked(recorder.getConversation).mockResolvedValue(record as any);
      vi.mocked(recorder.listConversations).mockResolvedValueOnce([{ id: 'c1', ownerId: 'U1', turnCount: 0 }] as any);

      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;
      const headers = { Authorization: `Bearer ${TEST_TOKEN}` };

      const withList = await injectWebServer({ method: 'GET', url: '/conversations/c1', headers });
      expect(withList.statusCode).toBe(200);
      expect(withList.headers['content-type']).toContain('text/html');
      // #1315 — the list is the viewer's, and the owner and channel it was filtered by stay on the server.
      expect(viewer.renderConversationViewPage).toHaveBeenLastCalledWith(record, [{ id: 'c1', turnCount: 0 }]);

      vi.mocked(recorder.listConversations).mockRejectedValueOnce(new Error('index unreadable'));
      const alone = await injectWebServer({ method: 'GET', url: '/conversations/c1', headers });
      expect(alone.statusCode).toBe(200);
      expect(viewer.renderConversationViewPage).toHaveBeenLastCalledWith(record, undefined);

      vi.mocked(recorder.getConversation).mockResolvedValue(null);
      const missing = await injectWebServer({ method: 'GET', url: '/conversations/nope', headers });
      expect(missing.statusCode).toBe(404);
    });
  });

  describe('Slack SSO /auth/sso (#704)', () => {
    beforeEach(() => {
      mockConfig.oauth.jwtSecret = 'test-jwt-secret';
      mockConfig.conversation.viewerToken = '';
    });

    it('redeems a valid exchange token: sets cookie and redirects', async () => {
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      const token = issueSlackToken({ slackUserId: 'U_SSO', email: 'sso@slack.local', name: 'SSO User' });

      const response = await injectWebServer({
        method: 'GET',
        url: `/auth/sso?token=${encodeURIComponent(token)}`,
      });

      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('/dashboard/U_SSO');
      const setCookie = response.headers['set-cookie'];
      expect(setCookie).toBeDefined();
      const cookieStr = Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie);
      expect(cookieStr).toContain('soma_dash_token=');
      expect(cookieStr).toContain('HttpOnly');
      expect(cookieStr).toContain('SameSite=Lax');
    });

    it('rejects a second redemption of the same exchange token (jti consumed)', async () => {
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      const token = issueSlackToken({ slackUserId: 'U_SSO', email: 'e@x', name: 'N' });

      const first = await injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
      expect(first.statusCode).toBe(302);
      expect(first.headers.location).toBe('/dashboard/U_SSO');

      const replay = await injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
      expect(replay.statusCode).toBe(302);
      expect(replay.headers.location).toBe('/login?error=sso_consumed');
      // No cookie issued on replay
      expect(replay.headers['set-cookie']).toBeUndefined();
    });

    it('rejects a session-type JWT passed as an exchange token', async () => {
      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      // Forge a token that looks like a session cookie (no type='sso_exchange').
      const jwt = await import('jsonwebtoken');
      const sessionLike = jwt.sign({ sub: 'U1', email: 'e@x', name: 'N', provider: 'slack' }, 'test-jwt-secret', {
        expiresIn: 3600,
      });
      const response = await injectWebServer({
        method: 'GET',
        url: `/auth/sso?token=${encodeURIComponent(sessionLike)}`,
      });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('/login?error=sso_invalid');
    });

    it('shows a session-switch confirmation page when a different user is already logged in', async () => {
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      // Existing session cookie for UA.
      const jwt = await import('jsonwebtoken');
      const existingSession = jwt.sign(
        { sub: 'UA', email: 'a@x', name: 'Alice', provider: 'slack' },
        'test-jwt-secret',
        { expiresIn: 3600 },
      );
      // Fresh exchange token for UB.
      const exchange = issueSlackToken({ slackUserId: 'UB', email: 'b@x', name: 'Bob' });

      const response = await injectWebServer({
        method: 'GET',
        url: `/auth/sso?token=${encodeURIComponent(exchange)}`,
        headers: { cookie: `soma_dash_token=${encodeURIComponent(existingSession)}` },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.body).toContain('Switch accounts?');
      expect(response.body).toContain('Alice'); // current user
      expect(response.body).toContain('Bob'); // requested user
      // The jti MUST NOT be consumed on the interstitial path — user
      // might still cancel. Verify the token can still POST-confirm.
      expect(response.headers['set-cookie']).toBeUndefined();
    });

    it('POST /auth/sso/confirm redeems the switch explicitly when same-origin', async () => {
      mockConfig.conversation.viewerUrl = 'http://localhost:3000';
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      const exchange = issueSlackToken({ slackUserId: 'UC', email: 'c@x', name: 'Carol' });
      const body = `token=${encodeURIComponent(exchange)}`;
      const response = await injectWebServer({
        method: 'POST',
        url: '/auth/sso/confirm',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://localhost:3000',
        },
        payload: body,
      });
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe('/dashboard/UC');
      const setCookie = response.headers['set-cookie'];
      expect(Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie)).toContain('soma_dash_token=');
      mockConfig.conversation.viewerUrl = '';
    });

    it('POST /auth/sso/confirm REJECTS cross-origin submit (CSRF guard)', async () => {
      mockConfig.conversation.viewerUrl = 'http://localhost:3000';
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      const exchange = issueSlackToken({ slackUserId: 'UA', email: 'a@x', name: 'Attacker' });
      const body = `token=${encodeURIComponent(exchange)}`;
      const response = await injectWebServer({
        method: 'POST',
        url: '/auth/sso/confirm',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://evil.example.com',
        },
        payload: body,
      });
      expect(response.statusCode).toBe(403);
      expect(response.headers['set-cookie']).toBeUndefined();
      mockConfig.conversation.viewerUrl = '';
    });

    it('POST /auth/sso/confirm REJECTS when Origin and Referer are both absent', async () => {
      mockConfig.conversation.viewerUrl = 'http://localhost:3000';
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      const exchange = issueSlackToken({ slackUserId: 'UA', email: 'a@x', name: 'A' });
      const body = `token=${encodeURIComponent(exchange)}`;
      const response = await injectWebServer({
        method: 'POST',
        url: '/auth/sso/confirm',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: body,
      });
      expect(response.statusCode).toBe(403);
      expect(response.headers['set-cookie']).toBeUndefined();
      mockConfig.conversation.viewerUrl = '';
    });

    it('interstitial fires when bearer:admin cookie is already present for a different identity', async () => {
      mockConfig.conversation.viewerToken = 'admin-viewer-token';
      const { startWebServer, injectWebServer } = await import('../web-server');
      const { issueSlackToken } = await import('../oauth');
      await startWebServer({ listen: false });
      server = true;

      const exchange = issueSlackToken({ slackUserId: 'UB', email: 'b@x', name: 'Bob' });

      const response = await injectWebServer({
        method: 'GET',
        url: `/auth/sso?token=${encodeURIComponent(exchange)}`,
        headers: { cookie: `soma_dash_token=${encodeURIComponent('bearer:admin-viewer-token')}` },
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('Switch accounts?');
      expect(response.body).toContain('Admin (API token)');
      expect(response.body).toContain('Bob');
      expect(response.headers['cache-control']).toContain('no-store');
      // jti preserved for the later POST
      expect(response.headers['set-cookie']).toBeUndefined();
      mockConfig.conversation.viewerToken = '';
    });

    it('redirects with sso_invalid on a bogus token', async () => {
      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({ method: 'GET', url: '/auth/sso?token=not-a-jwt' });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('/login?error=sso_invalid');
      expect(response.headers['set-cookie']).toBeUndefined();
    });

    it('redirects with sso_missing when token querystring absent', async () => {
      const { startWebServer, injectWebServer } = await import('../web-server');
      await startWebServer({ listen: false });
      server = true;

      const response = await injectWebServer({ method: 'GET', url: '/auth/sso' });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('/login?error=sso_missing');
    });
  });

  describe('getViewerBaseUrl hostname fallback (#715)', () => {
    it('prefers config.viewerUrl when set', async () => {
      mockConfig.conversation.viewerUrl = 'http://my-reverse-proxy:8080';
      const { getViewerBaseUrl } = await import('../web-server');
      expect(getViewerBaseUrl()).toBe('http://my-reverse-proxy:8080');
      mockConfig.conversation.viewerUrl = '';
    });

    it('falls back to viewerHost when it is a real hostname, not a bind token', async () => {
      mockConfig.conversation.viewerUrl = '';
      mockConfig.conversation.viewerPort = 33000;
      mockConfig.conversation.viewerHost = 'devbox-b';
      const { getViewerBaseUrl } = await import('../web-server');
      expect(getViewerBaseUrl()).toBe('http://devbox-b:33000');
      mockConfig.conversation.viewerHost = '127.0.0.1';
      mockConfig.conversation.viewerPort = 0;
    });

    it('a dashboard bound to this machine alone is linked at the address it answers on', async () => {
      mockConfig.conversation.viewerUrl = '';
      mockConfig.conversation.viewerPort = 33000;
      const { getViewerBaseUrl } = await import('../web-server');
      for (const bind of ['127.0.0.1', 'localhost']) {
        mockConfig.conversation.viewerHost = bind;
        expect(getViewerBaseUrl()).toBe(`http://${bind}:33000`);
      }
      mockConfig.conversation.viewerHost = '127.0.0.1';
      mockConfig.conversation.viewerPort = 0;
    });

    it('falls back to os.hostname() when it is bound to every interface', async () => {
      mockConfig.conversation.viewerUrl = '';
      mockConfig.conversation.viewerPort = 33000;
      const os = await import('node:os');
      const { getViewerBaseUrl } = await import('../web-server');
      for (const bind of ['0.0.0.0', '::']) {
        mockConfig.conversation.viewerHost = bind;
        expect(getViewerBaseUrl()).toBe(`http://${os.hostname() || 'localhost'}:33000`);
      }
      mockConfig.conversation.viewerHost = '127.0.0.1';
      mockConfig.conversation.viewerPort = 0;
    });

    it('puts an IPv6 bind in brackets', async () => {
      mockConfig.conversation.viewerUrl = '';
      mockConfig.conversation.viewerPort = 33000;
      mockConfig.conversation.viewerHost = '::1';
      const { getViewerBaseUrl } = await import('../web-server');
      expect(getViewerBaseUrl()).toBe('http://[::1]:33000');
      mockConfig.conversation.viewerHost = '127.0.0.1';
      mockConfig.conversation.viewerPort = 0;
    });
  });

  describe('Write access policy (#716)', () => {
    let requireWriteAccess: typeof import('../web-server').requireWriteAccess;

    beforeEach(async () => {
      const mod = await import('../web-server');
      requireWriteAccess = mod.requireWriteAccess;
    });

    function makeReply() {
      const calls: Array<{ status: number; body: any }> = [];
      let status = 200;
      const reply = {
        status(code: number) {
          status = code;
          return this;
        },
        send(body: any) {
          calls.push({ status, body });
        },
        get _calls() {
          return calls;
        },
      };
      return reply;
    }

    function makeRequest(authContext: any, headers: Record<string, string> = {}) {
      return { headers, authContext } as any;
    }

    it('allows bearer_header (admin viewer token) for any owner', () => {
      const r = makeReply();
      const req = makeRequest({ mode: 'bearer_header', isAdmin: true });
      expect(requireWriteAccess(req, r as any, 'someone-else')).toBe(true);
      expect((r as any)._calls).toHaveLength(0);
    });

    it('allows owner of resource', () => {
      const r = makeReply();
      const req = makeRequest({ mode: 'oauth_jwt', userId: 'UA', isAdmin: false });
      expect(requireWriteAccess(req, r as any, 'UA')).toBe(true);
    });

    it('rejects non-owner non-admin', () => {
      const r = makeReply();
      const req = makeRequest({ mode: 'oauth_jwt', userId: 'UA', isAdmin: false });
      expect(requireWriteAccess(req, r as any, 'UB')).toBe(false);
      expect((r as any)._calls[0].status).toBe(403);
    });

    it('rejects admin without X-Admin-Mode header (safe mode)', () => {
      const r = makeReply();
      const req = makeRequest({ mode: 'oauth_jwt', userId: 'UA', isAdmin: true });
      expect(requireWriteAccess(req, r as any, 'UB')).toBe(false);
      expect((r as any)._calls[0].status).toBe(403);
    });

    it('allows admin WITH X-Admin-Mode: on header', () => {
      const r = makeReply();
      const req = makeRequest({ mode: 'oauth_jwt', userId: 'UA', isAdmin: true }, { 'x-admin-mode': 'on' });
      expect(requireWriteAccess(req, r as any, 'UB')).toBe(true);
    });

    it('rejects non-admin even when X-Admin-Mode: on is forged', () => {
      const r = makeReply();
      const req = makeRequest({ mode: 'oauth_jwt', userId: 'UA', isAdmin: false }, { 'x-admin-mode': 'on' });
      expect(requireWriteAccess(req, r as any, 'UB')).toBe(false);
      expect((r as any)._calls[0].status).toBe(403);
    });
  });
});
