import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The 서버 도구 tab's GitHub accounts (dev-tools `gh` `account`, #1578 decision 12): an admin adds the account `gh`
 * may approve or merge as — its token goes to the secret store, its rules to `config.json` `server-tools.<name>.github`
 * — in one step from the page, lists the accounts, and removes one. No value ever leaves the server; every change is a
 * line in the audit ledger.
 */

const mockConfig = {
  conversation: { summaryModel: 'x', viewerHost: '127.0.0.1', viewerPort: 0, viewerUrl: '', viewerToken: 'test-token' },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({ config: mockConfig }));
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
vi.mock('../../session-archive', () => ({ getArchiveStore: () => ({ listRecent: () => [] }) }));

const CONFIG = {
  mcpServers: { other: { command: 'x' } },
  'server-tools': {
    permission: { db_query: 'read', logs: 'read' },
    dev2: {
      envUser: 'env:acme-dev2',
      ssh: { host: 'dev2' },
      databases: { app: { type: 'mysql', password: { $secret: 'dev2-db' } } },
      github: { repos: ['acme/app'], token: { $secret: 'gh-missing' } },
    },
    phoneonly: { phone: { apiKey: { $secret: 'phone-key' } } },
  },
};

describe('server-tools routes — GitHub accounts', () => {
  let stopWebServer: any;
  let inject: any;
  let secretsRoutes: typeof import('../secrets-routes');
  let routes: typeof import('../server-tools-routes');
  let root: string;
  let configFile: string;
  let dataDir: string;

  beforeEach(async () => {
    vi.resetModules();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-routes-'));
    configFile = path.join(root, 'config.json');
    dataDir = process.env.DATA_DIR as string;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(configFile, `${JSON.stringify(CONFIG, null, 2)}\n`);
    fs.mkdirSync(path.join(root, 'secrets'), { mode: 0o700 });
    fs.writeFileSync(path.join(root, 'secrets', 'dev2-db'), 'x', { mode: 0o600 });
    const webServer = await import('../web-server');
    stopWebServer = webServer.stopWebServer;
    inject = webServer.injectWebServer;
    secretsRoutes = await import('../secrets-routes');
    routes = await import('../server-tools-routes');
    const paths = { secretsDir: path.join(root, 'secrets'), dataDir, configFile };
    secretsRoutes.setSecretsPathsForTests(paths);
    routes.setServerToolsPathsForTests(paths);
    secretsRoutes.setSecretsUserSourceForTests(() => [
      { userId: 'U_A', slackDisplayName: '에이', accepted: true },
      { userId: 'U_B', slackDisplayName: '비', accepted: true },
    ]);
    const grants = await import('../../user-skill-grants-store');
    grants.grantEnvironment('env:acme-dev2', 'U_B');
    await webServer.startWebServer({ listen: false });
  }, 60_000);

  afterEach(async () => {
    secretsRoutes.setSecretsPathsForTests(null);
    secretsRoutes.setSecretsUserSourceForTests(null);
    routes.setServerToolsPathsForTests(null);
    await stopWebServer();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function headers(user = 'U_ADMIN', mode = true) {
    const { issueSlackToken } = await import('../oauth');
    const token = issueSlackToken({ slackUserId: user, email: `${user}@slack.local`, name: user });
    const sso = await inject({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await inject({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, 'x-csrf-token': me.csrfToken as string, ...(mode ? { 'x-admin-mode': 'on' } : {}) };
  }
  async function call(method: string, url: string, h: Record<string, string>, payload?: unknown) {
    const res = await inject({
      method,
      url,
      headers: payload === undefined ? h : { ...h, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { payload }),
    });
    return { status: res.statusCode as number, body: JSON.parse(res.body || 'null') };
  }
  const ledger = () =>
    fs
      .readFileSync(path.join(dataDir, 'secret-audit.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

  const ACCOUNT = {
    token: 'ghp_exampleTokenValue0123456789',
    repos: ['2lab-ai/soma-work', '2lab-ai/llmux'],
    approveAuthors: ['zhuge-liang-bot[bot]'],
    approveBases: ['main'],
  };
  const secretFile = (name: string) => path.join(root, 'secrets', name);
  const config = () => JSON.parse(fs.readFileSync(configFile, 'utf-8'));

  it('adds an account in one step: the token to the secret store, the rules to server-tools.<name>.github', async () => {
    const h = await headers();
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, created: true, tokenSecret: 'github-reviewer' });
    expect(JSON.stringify(r.body)).not.toContain(ACCOUNT.token);
    expect(fs.readFileSync(secretFile('github-reviewer'), 'utf-8')).toBe(ACCOUNT.token);
    const after = config();
    expect(after['server-tools'].reviewer).toEqual({
      github: {
        token: { $secret: 'github-reviewer' },
        repos: ACCOUNT.repos,
        approveWhen: { authors: ACCOUNT.approveAuthors, bases: ACCOUNT.approveBases },
      },
    });
    // Nothing else of the file moved.
    expect(after.mcpServers).toEqual(CONFIG.mcpServers);
    expect(after['server-tools'].permission).toEqual(CONFIG['server-tools'].permission);
    expect(after['server-tools'].dev2).toEqual(CONFIG['server-tools'].dev2);
    expect(fs.readFileSync(configFile, 'utf-8')).not.toContain(ACCOUNT.token);
    expect(ledger().map((l) => [l.action, l.name])).toEqual([
      ['secret.create', 'github-reviewer'],
      ['github.account.set', 'reviewer'],
    ]);
  });

  it('lists the accounts the gh tool can choose — names, repos and rules, never a value', async () => {
    const h = await headers();
    await call('PUT', '/api/server-tools/github-accounts/reviewer', h, {
      ...ACCOUNT,
      mergeAuthors: ['zhuge-liang-bot[bot]'],
      mergeBases: ['main'],
      mergeMethods: ['squash'],
      requiredChecks: ['quality-gates'],
    });
    const r = await call('GET', '/api/server-tools', h);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(ACCOUNT.token);
    const byName = Object.fromEntries(r.body.githubAccounts.map((a: { name: string }) => [a.name, a]));
    expect(byName.reviewer).toEqual({
      name: 'reviewer',
      repos: ACCOUNT.repos,
      approveWhen: { authors: ACCOUNT.approveAuthors, bases: ACCOUNT.approveBases },
      mergeWhen: { authors: ['zhuge-liang-bot[bot]'], bases: ['main'] },
      mergeMethods: ['squash'],
      requiredChecks: ['quality-gates'],
      tokenSecret: 'github-reviewer',
      tokenStored: true,
    });
    // An environment's account is listed too, with its token missing from the store said so.
    expect(byName.dev2).toMatchObject({
      name: 'dev2',
      envUser: 'env:acme-dev2',
      tokenSecret: 'gh-missing',
      tokenStored: false,
    });
  });

  it('refuses what the gh tool would refuse — a bad name, a bad repo, no rule, a bad merge method — and writes nothing', async () => {
    const h = await headers();
    const bad: Array<[string, Record<string, unknown>]> = [
      ['bad name!', ACCOUNT],
      ['permission', ACCOUNT],
      ['reviewer', { ...ACCOUNT, repos: [] }],
      ['reviewer', { ...ACCOUNT, repos: ['not-a-repo'] }],
      ['reviewer', { ...ACCOUNT, approveBases: [], approveAuthors: [] }],
      ['reviewer', { ...ACCOUNT, mergeBases: ['main'], mergeMethods: ['fast-forward'] }],
      ['reviewer', { ...ACCOUNT, token: '' }],
      ['reviewer', { ...ACCOUNT, token: 'two words' }],
    ];
    for (const [name, body] of bad) {
      const r = await call('PUT', `/api/server-tools/github-accounts/${encodeURIComponent(name)}`, h, body);
      expect(r.status, `${name} ${JSON.stringify(body)}`).toBe(400);
    }
    expect(config()).toEqual(CONFIG);
    expect(fs.existsSync(secretFile('github-reviewer'))).toBe(false);
  });

  it('an account that exists is replaced only on purpose; without a new token the stored one is kept', async () => {
    const h = await headers();
    expect((await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT)).status).toBe(200);
    expect((await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT)).status).toBe(409);
    const { token: _t, ...noToken } = ACCOUNT;
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', h, {
      ...noToken,
      approveBases: ['main', 'develop'],
      replace: true,
    });
    expect(r.status).toBe(200);
    expect(r.body.created).toBe(false);
    expect(fs.readFileSync(secretFile('github-reviewer'), 'utf-8')).toBe(ACCOUNT.token);
    expect(config()['server-tools'].reviewer.github.approveWhen.bases).toEqual(['main', 'develop']);
    // A new account with no token: nothing to act with.
    expect((await call('PUT', '/api/server-tools/github-accounts/other', h, noToken)).status).toBe(400);
  });

  it('an existing server gets a github section next to its own; the section is never one another account owns', async () => {
    const h = await headers();
    const r = await call('PUT', '/api/server-tools/github-accounts/phoneonly', h, ACCOUNT);
    expect(r.status).toBe(200);
    expect(config()['server-tools'].phoneonly).toEqual({
      ...CONFIG['server-tools'].phoneonly,
      github: expect.objectContaining({ token: { $secret: 'github-phoneonly' } }),
    });
    // dev2 already has a github section (an environment's): replacing it needs `replace`.
    expect((await call('PUT', '/api/server-tools/github-accounts/dev2', h, ACCOUNT)).status).toBe(409);
  });

  it('removes an account: its github section and the token it alone used; the rest of the server stays', async () => {
    const h = await headers();
    await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT);
    await call('PUT', '/api/server-tools/github-accounts/phoneonly', h, ACCOUNT);
    expect((await call('DELETE', '/api/server-tools/github-accounts/reviewer', h)).status).toBe(200);
    expect(config()['server-tools'].reviewer).toBeUndefined();
    expect(fs.existsSync(secretFile('github-reviewer'))).toBe(false);
    expect((await call('DELETE', '/api/server-tools/github-accounts/phoneonly', h)).status).toBe(200);
    expect(config()['server-tools'].phoneonly).toEqual(CONFIG['server-tools'].phoneonly);
    expect((await call('DELETE', '/api/server-tools/github-accounts/nope', h)).status).toBe(404);
    expect(ledger().map((l) => l.action)).toContain('github.account.remove');
  });

  // Review of #1657 (P1): a failed config write changes no credential. Root cannot be refused a write, so the case
  // needs an ordinary user (every CI runner is one).
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  it.skipIf(asRoot)(
    'a change whose config write fails leaves the token as it was — a new one gone, a replaced one back',
    async () => {
      const h = await headers();
      const readOnly = () => fs.chmodSync(root, 0o555);
      const writable = () => fs.chmodSync(root, 0o755);
      try {
        readOnly();
        const fresh = await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT);
        expect(fresh.status).toBe(500);
        expect(fs.existsSync(secretFile('github-reviewer'))).toBe(false);
        // The ledger says the token was taken back, not only that it was made (review P2).
        expect(ledger().map((l) => [l.action, l.name])).toEqual([
          ['secret.create', 'github-reviewer'],
          ['secret.delete', 'github-reviewer'],
        ]);
        writable();
        expect((await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT)).status).toBe(200);
        readOnly();
        const replaced = await call('PUT', '/api/server-tools/github-accounts/reviewer', h, {
          ...ACCOUNT,
          token: 'ghp_theNewTokenThatMustNotStick',
          replace: true,
        });
        expect(replaced.status).toBe(500);
        expect(fs.readFileSync(secretFile('github-reviewer'), 'utf-8')).toBe(ACCOUNT.token);
        expect(
          ledger()
            .slice(-2)
            .map((l) => [l.action, l.name]),
        ).toEqual([
          ['secret.overwrite', 'github-reviewer'],
          ['secret.overwrite', 'github-reviewer'],
        ]);
      } finally {
        writable();
      }
    },
  );

  it('never takes over a secret of that name the account does not already use', async () => {
    fs.writeFileSync(secretFile('github-reviewer'), 'sentinel', { mode: 0o600 });
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', await headers(), ACCOUNT);
    expect(r.status).toBe(409);
    expect(fs.readFileSync(secretFile('github-reviewer'), 'utf-8')).toBe('sentinel');
    expect(config()).toEqual(CONFIG);
  });

  // Review of #1657 (P1): on a case-insensitive disk (macOS default) github-Reviewer and github-reviewer are one file.
  it('never takes over a secret whose name differs only in case — on any disk', async () => {
    fs.writeFileSync(secretFile('github-Reviewer'), 'sentinel', { mode: 0o600 });
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', await headers(), ACCOUNT);
    expect(r.status).toBe(409);
    expect(fs.readFileSync(secretFile('github-Reviewer'), 'utf-8')).toBe('sentinel');
    expect(config()).toEqual(CONFIG);
  });

  it('a new token for an existing account replaces the stored one, with the new rules', async () => {
    const h = await headers();
    expect((await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT)).status).toBe(200);
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', h, {
      ...ACCOUNT,
      token: 'ghp_theRotatedToken',
      approveBases: ['main', 'release'],
      replace: true,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ created: false, tokenSecret: 'github-reviewer' });
    expect(fs.readFileSync(secretFile('github-reviewer'), 'utf-8')).toBe('ghp_theRotatedToken');
    expect(config()['server-tools'].reviewer.github).toMatchObject({
      token: { $secret: 'github-reviewer' },
      approveWhen: { bases: ['main', 'release'] },
    });
    expect(
      ledger()
        .slice(-2)
        .map((l) => [l.action, l.name]),
    ).toEqual([
      ['secret.overwrite', 'github-reviewer'],
      ['github.account.set', 'reviewer'],
    ]);
  });

  it('a config with no server-tools section gets none — nothing written, no secret made', async () => {
    const bare = `${JSON.stringify({ mcpServers: CONFIG.mcpServers }, null, 2)}\n`;
    fs.writeFileSync(configFile, bare);
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', await headers(), ACCOUNT);
    expect(r.status).toBe(409);
    expect(fs.readFileSync(configFile, 'utf-8')).toBe(bare);
    expect(fs.existsSync(secretFile('github-reviewer'))).toBe(false);
  });

  it('removing a token another server names in another case keeps it', async () => {
    const h = await headers();
    expect((await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT)).status).toBe(200);
    const doc = config();
    doc['server-tools'].mirror = {
      github: { ...doc['server-tools'].reviewer.github, token: { $secret: 'github-Reviewer' } },
    };
    fs.writeFileSync(configFile, `${JSON.stringify(doc, null, 2)}\n`);
    const r = await call('DELETE', '/api/server-tools/github-accounts/reviewer', h);
    expect(r.status).toBe(200);
    expect(r.body.tokenRemoved).toBe(false);
    expect(fs.existsSync(secretFile('github-reviewer'))).toBe(true);
  });

  it('an account may be named like an object property (constructor, toString)', async () => {
    const h = await headers();
    for (const name of ['constructor', 'toString']) {
      const r = await call('PUT', `/api/server-tools/github-accounts/${name}`, h, ACCOUNT);
      expect(r.status, name).toBe(200);
      expect(config()['server-tools'][name].github.token).toEqual({ $secret: `github-${name}` });
    }
  });

  it('removing keeps a token another server uses, and a token stored under a name of its own', async () => {
    const h = await headers();
    expect((await call('PUT', '/api/server-tools/github-accounts/reviewer', h, ACCOUNT)).status).toBe(200);
    // Another server names the same secret.
    const doc = config();
    doc['server-tools'].mirror = { github: { ...doc['server-tools'].reviewer.github } };
    fs.writeFileSync(configFile, `${JSON.stringify(doc, null, 2)}\n`);
    const shared = await call('DELETE', '/api/server-tools/github-accounts/reviewer', h);
    expect(shared.status).toBe(200);
    expect(shared.body.tokenRemoved).toBe(false);
    expect(fs.existsSync(secretFile('github-reviewer'))).toBe(true);
    // An environment's account whose token has a hand-made name: the section goes, the secret and the server stay.
    fs.writeFileSync(secretFile('gh-missing'), 'x', { mode: 0o600 });
    const own = await call('DELETE', '/api/server-tools/github-accounts/dev2', h);
    expect(own.status).toBe(200);
    expect(own.body.tokenRemoved).toBe(false);
    expect(fs.existsSync(secretFile('gh-missing'))).toBe(true);
    const { github: _gone, ...rest } = CONFIG['server-tools'].dev2;
    expect(config()['server-tools'].dev2).toEqual(rest);
  });

  it('a required check keeps the spaces and commas in its name (a matrix job)', async () => {
    const h = await headers();
    const checks = ['Build and test', 'test (ubuntu-latest, 22)', 'lint'];
    const r = await call('PUT', '/api/server-tools/github-accounts/reviewer', h, {
      ...ACCOUNT,
      requiredChecks: checks,
    });
    expect(r.status).toBe(200);
    expect(config()['server-tools'].reviewer.github.requiredChecks).toEqual(checks);
  });

  it('only an admin in admin mode changes accounts', async () => {
    expect(
      (await call('PUT', '/api/server-tools/github-accounts/reviewer', await headers('U_A'), ACCOUNT)).status,
    ).toBe(403);
    expect(
      (await call('PUT', '/api/server-tools/github-accounts/reviewer', await headers('U_ADMIN', false), ACCOUNT))
        .status,
    ).toBe(403);
    expect((await call('GET', '/api/server-tools', await headers('U_A'))).status).toBe(403);
    expect(config()).toEqual(CONFIG);
  });
});
