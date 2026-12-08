import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The settings page 토큰 알림 tab, server half: an admin reads where the token alert goes (by default the
 * release-notes channel, calling the admins) and what the hourly monitor measured, changes the channel and whom it
 * calls (a person by name, a user or team id), and runs a check by hand. Only an admin signed in with Slack; a
 * change needs admin mode and CSRF.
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
vi.mock('../../admin-utils', () => ({
  isAdminUser: (id: string) => id === 'U_ADMIN',
  getAdminUsers: () => new Set(['U_ADMIN']),
}));
vi.mock('../../release-notifier', () => ({ getConfiguredUpdateChannel: () => '#ai-reports' }));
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

describe('token alert routes (토큰 알림 tab)', () => {
  let stopWebServer: any;
  let inject: any;
  let root: string;
  let settings: any;
  let checks: number;

  beforeEach(async () => {
    vi.resetModules();
    checks = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-alert-routes-'));
    const webServer = await import('../web-server');
    stopWebServer = webServer.stopWebServer;
    inject = webServer.injectWebServer;
    const { setSecretsUserSourceForTests } = await import('../secrets-routes');
    setSecretsUserSourceForTests(() => [
      { userId: 'U_ADMIN', slackName: 'zhuge', accepted: true },
      { userId: 'U0SAUL0001', slackName: 'saul', accepted: true },
    ]);
    const { TokenAlertSettings, setActiveTokenAlertSettings } = await import('../../token-burn/alert-settings');
    settings = new TokenAlertSettings(root);
    setActiveTokenAlertSettings(settings);
    const { setActiveTokenBurnMonitor } = await import('../../token-burn/monitor');
    let last: any = null;
    setActiveTokenBurnMonitor({
      lastResult: () => last,
      history: () => [
        { at: 1, hours: 1, groups: [{ group: 'claude', label: 'Claude', unitsPerHour: 0.2, alert: false }] },
      ],
      episodes: () => ({}),
      check: async () => {
        checks += 1;
        last = {
          at: 1,
          trigger: 'manual',
          groups: [],
          posts: [{ group: 'claude', kind: 'alert', channel: 'C1', ts: '1' }],
        };
        return last;
      },
    } as any);
    await webServer.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    const { setActiveTokenAlertSettings } = await import('../../token-burn/alert-settings');
    setActiveTokenAlertSettings(undefined);
    const { setActiveTokenBurnMonitor } = await import('../../token-burn/monitor');
    setActiveTokenBurnMonitor(undefined);
    await stopWebServer();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function signIn(slackUserId: string) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId, email: `${slackUserId}@slack.local`, name: slackUserId });
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string, 'content-type': 'application/json' };
  }
  async function call(method: string, url: string, headers: Record<string, string>, payload?: unknown) {
    const { 'content-type': type, ...rest } = headers;
    const sent = payload === undefined ? rest : { ...rest, ...(type ? { 'content-type': type } : {}) };
    const res = await inject({ method, url, headers: sent, ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode as number, body: JSON.parse(res.body || 'null') };
  }
  const URL = '/api/settings/token-alert';

  it('an admin reads the defaults: the release-notes channel, the admins, 3 hours — and the hourly history', async () => {
    const res = await call('GET', URL, await signIn('U_ADMIN'));
    expect(res.status).toBe(200);
    expect(res.body.effective).toMatchObject({
      enabled: true,
      channel: '#ai-reports',
      channelFrom: 'release-notes',
      mentions: [{ token: 'U_ADMIN', name: 'zhuge' }],
      mentionsFrom: 'admins',
      thresholdHours: 3,
    });
    expect(res.body.settings).toEqual({ enabled: true, channel: null, mentions: null, thresholdHours: null });
    expect(res.body.monitor.history[0].groups[0]).toMatchObject({ group: 'claude', unitsPerHour: 0.2 });
  });

  it('sets the channel to #ai and calls @saul (a name it knows), then goes back to the defaults with null', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const set = await call('PUT', URL, h, { channel: '#ai', mentions: '@saul', thresholdHours: 2 });
    expect(set.status).toBe(200);
    expect(set.body.effective).toMatchObject({
      channel: '#ai',
      channelFrom: 'setting',
      mentions: [{ token: 'U0SAUL0001', name: 'saul' }],
      mentionsFrom: 'setting',
      thresholdHours: 2,
    });
    expect(settings.get()).toMatchObject({ channel: '#ai', mentions: ['U0SAUL0001'], thresholdHours: 2 });

    const back = await call('PUT', URL, h, { channel: null, mentions: null, thresholdHours: null });
    expect(back.body.effective).toMatchObject({ channel: '#ai-reports', mentionsFrom: 'admins', thresholdHours: 3 });
  });

  it('refuses a channel, a mention or a threshold it cannot use, and keeps the setting', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    expect((await call('PUT', URL, h, { channel: '#has space' })).status).toBe(400);
    const unknown = await call('PUT', URL, h, { mentions: ['@nobody'] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toContain('@nobody');
    expect((await call('PUT', URL, h, { thresholdHours: 100 })).status).toBe(400);
    expect((await call('PUT', URL, h, { enabled: 'yes' })).status).toBe(400);
    expect(settings.get()).toEqual({ version: 1, enabled: true, channel: null, mentions: null, thresholdHours: null });
  });

  it('refuses a channel the bot cannot find, and says when Slack could not be asked (review #4)', async () => {
    const { setTokenAlertChannelResolver } = await import('../../token-burn/alert-settings');
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    setTokenAlertChannelResolver(async (c) => (c === '#ai' ? 'C0CHAN0001' : null));
    const missing = await call('PUT', URL, h, { channel: '#nope' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain('#nope');
    expect((await call('PUT', URL, h, { channel: '#ai' })).status).toBe(200);
    setTokenAlertChannelResolver(async () => {
      throw new Error('ratelimited');
    });
    expect((await call('PUT', URL, h, { channel: '#other' })).status).toBe(502);
    expect(settings.get().channel).toBe('#ai');
    setTokenAlertChannelResolver(undefined);
  });

  it('does not guess between two people with the same name (review #5)', async () => {
    const { setSecretsUserSourceForTests } = await import('../secrets-routes');
    setSecretsUserSourceForTests(() => [
      { userId: 'U_ADMIN', slackName: 'zhuge', accepted: true },
      { userId: 'U_KIM_A', slackName: 'kim', accepted: true },
      { userId: 'U_KIM_B', slackName: 'Kim', accepted: true },
    ]);
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const res = await call('PUT', URL, h, { mentions: '@kim' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('같은 이름이 여럿');
    expect((await call('PUT', URL, h, { mentions: 'U_KIM_B' })).status).toBe(400); // not an id shape: U_…
    expect((await call('PUT', URL, h, { mentions: 'U0KIMB0001' })).body.effective.mentions[0].token).toBe('U0KIMB0001');
  });

  it('refuses both writes without the CSRF token', async () => {
    const { 'x-csrf-token': _csrf, ...noCsrf } = await signIn('U_ADMIN');
    const h = { ...noCsrf, 'x-admin-mode': 'on' };
    expect((await call('PUT', URL, h, { channel: '#ai' })).status).toBe(403);
    expect((await call('POST', `${URL}/check`, h, {})).status).toBe(403);
    expect(settings.get().channel).toBeNull();
    expect(checks).toBe(0);
  });

  it('never reads a malformed mentions value as "mention nobody" (review round 3)', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    await call('PUT', URL, h, { mentions: 'U0SAUL0001' });
    for (const mentions of [42, { a: 1 }, [1, 2], true]) {
      expect((await call('PUT', URL, h, { mentions })).status).toBe(400);
    }
    expect(settings.get().mentions).toEqual(['U0SAUL0001']);
  });

  it('runs a check by hand in admin mode', async () => {
    const h = { ...(await signIn('U_ADMIN')), 'x-admin-mode': 'on' };
    const res = await call('POST', `${URL}/check`, h, {});
    expect(res.status).toBe(200);
    expect(checks).toBe(1);
    // The answer is the finished check, so the tab can say what it did.
    expect(res.body.monitor.last).toMatchObject({ trigger: 'manual', posts: [{ group: 'claude', kind: 'alert' }] });
  });

  it('a person who is not an admin, the viewer token, and a change without admin mode are refused', async () => {
    const alice = await signIn('U_ALICE');
    expect((await call('GET', URL, alice)).status).toBe(403);
    expect((await call('PUT', URL, { ...alice, 'x-admin-mode': 'on' }, { channel: '#x' })).status).toBe(403);
    const token = await inject({ method: 'GET', url: URL, headers: { Authorization: 'Bearer test-token' } });
    expect(token.statusCode).toBe(403);
    const noMode = await signIn('U_ADMIN');
    expect((await call('PUT', URL, noMode, { channel: '#x' })).status).toBe(403);
    expect((await call('POST', `${URL}/check`, noMode, {})).status).toBe(403);
    expect(settings.get().channel).toBeNull();
    expect(checks).toBe(0);
  });
});
