/** The key that signs dashboard sign-ins when the operator set none. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECRETS_DIR } from '../../env-paths';
import { listSecrets } from '../../secrets/secret-admin-store';

const FILE = path.join(SECRETS_DIR, '.dashboard-session-key');
/** By its name: the code uses the real path, and a macOS temp folder is behind a link. */
const isKeyFile = (file: string) => path.basename(file) === path.basename(FILE);

async function fresh() {
  vi.resetModules();
  return (await import('../session-secret')).generatedSessionSecret;
}

describe('generatedSessionSecret', () => {
  beforeEach(() => fs.rmSync(SECRETS_DIR, { recursive: true, force: true }));
  afterEach(() => fs.rmSync(SECRETS_DIR, { recursive: true, force: true }));

  it('is made once and survives a restart, readable by the bot alone', async () => {
    const first = (await fresh())();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await fresh())()).toBe(first);
    expect(fs.statSync(FILE).mode & 0o777).toBe(0o600);
  });

  it('a file cut short is replaced, never used as a weak key', async () => {
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    fs.writeFileSync(FILE, 'abc');
    expect((await fresh())()).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(FILE, 'utf-8').trim()).toHaveLength(64);
  });

  it('is kept in a store that is reached through a link', async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-store-'));
    fs.symlinkSync(real, SECRETS_DIR);
    try {
      const first = (await fresh())();
      expect(fs.readdirSync(real)).toEqual(['.dashboard-session-key']);
      expect((await fresh())()).toBe(first);
    } finally {
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('two processes that start together use the key of the one that saved first', async () => {
    const other = 'ab'.repeat(32);
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    vi.doMock('@soma/common/atomic-write', async (original) => {
      const real = await original<typeof import('@soma/common/atomic-write')>();
      return {
        ...real,
        // The other one looked too, found nothing, and saves its own while this one is still writing.
        atomicWriteFile: (...args: Parameters<typeof real.atomicWriteFile>) => {
          real.atomicWriteFile(...args);
          fs.writeFileSync(FILE, `${other}\n`);
        },
      };
    });
    try {
      expect((await fresh())()).toBe(other);
      expect(fs.readFileSync(FILE, 'utf-8').trim()).toBe(other);
      expect(fs.readdirSync(SECRETS_DIR)).toEqual(['.dashboard-session-key']);
    } finally {
      vi.doUnmock('@soma/common/atomic-write');
    }
  });

  it.each([
    ['nothing was there', undefined, 1],
    ['a damaged file was there', 'abc', 1],
    ['a damaged file was there at the second look too', 'abc', 2],
  ])('a key the other process saves right after a look is never deleted: %s', async (_, before, looks) => {
    const other = 'ab'.repeat(32);
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    if (before) fs.writeFileSync(FILE, before);
    let looked = 0;
    vi.doMock('node:fs', async (original) => {
      const real = await original<typeof import('node:fs')>();
      const watched = {
        readFileSync: (file: string, options: 'utf-8') => {
          try {
            return real.readFileSync(file, options);
          } finally {
            if (isKeyFile(file) && ++looked === looks) real.writeFileSync(FILE, `${other}\n`);
          }
        },
      };
      return { ...real, ...watched, default: { ...real, ...watched } };
    });
    try {
      expect((await fresh())()).toBe(other);
      expect(fs.readFileSync(FILE, 'utf-8').trim()).toBe(other);
      expect(fs.readdirSync(SECRETS_DIR)).toEqual(['.dashboard-session-key']);
    } finally {
      vi.doUnmock('node:fs');
    }
  });

  it.each([
    ['the other process moves the damaged file away first, and has not saved its own yet', 'other', undefined],
    ['the other process moves the damaged file away first, and has just saved its own', 'other', 'ab'.repeat(32)],
    ['this process moves it away, and the other one saves its own right after', 'this', 'ab'.repeat(32)],
  ])('%s: both use the key that is kept', async (_, mover, other) => {
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    fs.writeFileSync(FILE, 'abc');
    vi.doMock('node:fs', async (original) => {
      const real = await original<typeof import('node:fs')>();
      let moved = false;
      const watched = {
        renameSync: (from: string, to: string) => {
          if (!isKeyFile(from) || moved) return real.renameSync(from, to);
          moved = true;
          if (mover === 'other') real.rmSync(FILE);
          try {
            real.renameSync(from, to);
          } finally {
            if (other) real.writeFileSync(FILE, `${other}\n`);
          }
        },
      };
      return { ...real, ...watched, default: { ...real, ...watched } };
    });
    try {
      const secret = (await fresh())();
      expect(fs.readFileSync(FILE, 'utf-8').trim()).toBe(secret);
      if (other) expect(secret).toBe(other);
      expect(fs.readdirSync(SECRETS_DIR)).toEqual(['.dashboard-session-key']);
    } finally {
      vi.doUnmock('node:fs');
    }
  });

  it('a key of the other process that was moved away and cannot be put back stays on disk', async () => {
    const other = 'ab'.repeat(32);
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    fs.writeFileSync(FILE, 'abc');
    vi.doMock('node:fs', async (original) => {
      const real = await original<typeof import('node:fs')>();
      const failing = {
        renameSync: (from: string, to: string) => {
          if (isKeyFile(from)) real.writeFileSync(FILE, `${other}\n`); // saved right before the move
          real.renameSync(from, to);
        },
        linkSync: (from: string, to: string) => {
          if (from.endsWith('.aside')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
          real.linkSync(from, to);
        },
      };
      return { ...real, ...failing, default: { ...real, ...failing } };
    });
    try {
      expect((await fresh())()).toMatch(/^[0-9a-f]{64}$/);
      const left = fs.readdirSync(SECRETS_DIR);
      expect(left).toHaveLength(1);
      expect(fs.readFileSync(path.join(SECRETS_DIR, left[0]), 'utf-8').trim()).toBe(other);
    } finally {
      vi.doUnmock('node:fs');
    }
  });

  it('is flushed under its own name, not only under the temporary one', async () => {
    const flushed: string[][] = [];
    vi.doMock('@soma/common/atomic-write', async (original) => {
      const real = await original<typeof import('@soma/common/atomic-write')>();
      return { ...real, fsyncDir: (dir: string) => void flushed.push(fs.readdirSync(dir)) };
    });
    try {
      (await fresh())();
      expect(flushed[flushed.length - 1]).toContain('.dashboard-session-key');
    } finally {
      vi.doUnmock('@soma/common/atomic-write');
    }
  });

  it('a store that cannot be written still gives one key for this run, and another for the next', async () => {
    fs.writeFileSync(SECRETS_DIR, 'not a folder');
    const secret = await fresh();
    expect(secret()).toMatch(/^[0-9a-f]{64}$/);
    expect(secret()).toBe(secret());

    const next = (await fresh())();
    expect(next).toMatch(/^[0-9a-f]{64}$/);
    expect(next).not.toBe(secret());
  });

  it('is not one of the secrets an admin manages', async () => {
    (await fresh())();
    expect(listSecrets(SECRETS_DIR)).toEqual([]);
  });
});

describe('the sign-in cookie of an install that set no key', () => {
  it.each([
    ['no login configured', ''],
    ['a Google login', 'configured'],
  ])('still signs its owner in after a restart (%s)', async (_name, google) => {
    vi.stubEnv('CONVERSATION_VIEWER_TOKEN', '');
    vi.stubEnv('DASHBOARD_JWT_SECRET', '');
    vi.stubEnv('GOOGLE_CLIENT_ID', google);
    vi.stubEnv('GOOGLE_CLIENT_SECRET', google);
    const boot = async () => {
      vi.resetModules();
      const oauth = await import('../oauth');
      const server = Fastify();
      await oauth.registerOAuthRoutes(server);
      return { server, oauth };
    };
    try {
      const before = await boot();
      const token = before.oauth.issueSlackToken({ slackUserId: 'U1', email: 'a@x.com', name: 'A' });
      const login = await before.server.inject({ url: `/auth/sso?token=${encodeURIComponent(token)}` });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const me = (server: typeof before.server) => server.inject({ url: '/auth/me', headers: { cookie } });

      expect((await me((await boot()).server)).json()).toMatchObject({ user: { slackUserId: 'U1' } });

      // The key is what it hangs on: without it nobody is signed in.
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
      expect((await me((await boot()).server)).statusCode).toBe(401);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    }
  });

  it('may still write after a restart, with the token of its own page only', async () => {
    vi.stubEnv('CONVERSATION_VIEWER_TOKEN', '');
    vi.stubEnv('DASHBOARD_JWT_SECRET', '');
    const stop = vi.fn().mockResolvedValue(undefined);
    const boot = async () => {
      vi.resetModules();
      const web = await import('../web-server');
      const dashboard = await import('../dashboard');
      await web.startWebServer({ listen: false });
      const session = { sessionId: 's1', ownerId: 'U1', channelId: 'D1', threadTs: '1.1', state: 'MAIN' };
      dashboard.setDashboardSessionAccessor(
        () => new Map([['D1:1.1', { ...session, activityState: 'working', lastActivity: new Date() }]]) as never,
      );
      dashboard.setDashboardStopHandler(stop);
      return web;
    };
    let web = await boot();
    try {
      const token = (await import('../oauth')).issueSlackToken({ slackUserId: 'U1', email: 'a@x.com', name: 'A' });
      const login = await web.injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const csrf = async () =>
        (await web.injectWebServer({ method: 'GET', url: '/auth/me', headers: { cookie } })).json().csrfToken;
      const before = await csrf();
      await web.stopWebServer();
      web = await boot();

      const write = (headers: Record<string, string>) =>
        web.injectWebServer({
          method: 'POST',
          url: `/api/dashboard/session/${encodeURIComponent('D1:1.1')}/stop`,
          headers: { cookie, ...headers },
        });
      for (const headers of [{}, { 'x-csrf-token': 'f'.repeat(32) }]) {
        const refused = await write(headers as Record<string, string>);
        expect([refused.statusCode, refused.json().code]).toEqual([403, 'csrf_failed']);
      }
      expect(stop).not.toHaveBeenCalled();
      expect(await csrf()).toBe(before);
      expect((await write({ 'x-csrf-token': before })).statusCode).toBe(200);
      expect(stop).toHaveBeenCalledWith('D1:1.1');
    } finally {
      await web.stopWebServer();
      vi.unstubAllEnvs();
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    }
  });

  it('is renewed under its own name before it runs out, and is gone after a logout', async () => {
    vi.stubEnv('CONVERSATION_VIEWER_TOKEN', '');
    vi.stubEnv('DASHBOARD_JWT_SECRET', '');
    vi.resetModules();
    const web = await import('../web-server');
    const oauth = await import('../oauth');
    const name = oauth.sessionCookieName();
    const get = (url: string, cookie = '') => web.injectWebServer({ method: 'GET', url, headers: { cookie } });
    const cookieOf = (response: { headers: Record<string, unknown> }) =>
      String(response.headers['set-cookie']).split(';')[0];
    await web.startWebServer({ listen: false });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const token = oauth.issueSlackToken({ slackUserId: 'U1', email: 'a@x.com', name: 'A' });
      const first = cookieOf(await get(`/auth/sso?token=${encodeURIComponent(token)}`));
      const { iat, exp } = JSON.parse(Buffer.from(first.split('.')[1], 'base64url').toString());

      vi.setSystemTime((exp - (exp - iat) * 0.1) * 1000);
      const renewed = cookieOf(await get('/api/dashboard/sessions', first));
      expect(renewed.split('=')[0]).toBe(name);
      expect(renewed).not.toBe(first);

      vi.setSystemTime((exp + 60) * 1000);
      expect((await get('/auth/me', first)).statusCode).toBe(401);
      expect((await get('/auth/me', renewed)).json()).toMatchObject({ user: { slackUserId: 'U1' } });

      const out = await get('/auth/logout', renewed);
      const cleared = [out.headers['set-cookie']].flat().find((line) => String(line).startsWith(`${name}=`));
      expect(cleared).toMatch(/^[^=]+=;.*Max-Age=0/);
    } finally {
      vi.useRealTimers();
      await web.stopWebServer();
      vi.unstubAllEnvs();
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    }
  });

  it('is its own: a second install on the same machine does not replace it', async () => {
    vi.stubEnv('CONVERSATION_VIEWER_TOKEN', '');
    vi.stubEnv('DASHBOARD_JWT_SECRET', '');
    const install = async () => {
      vi.resetModules();
      return import('../oauth');
    };
    try {
      const first = await install();
      expect((await install()).sessionCookieName()).toBe(first.sessionCookieName());
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
      const second = await install();
      expect(second.sessionCookieName()).not.toBe(first.sessionCookieName());
      const jar = `${first.sessionCookieName()}=one; ${second.sessionCookieName()}=two`;
      expect([first.readSessionCookie(jar), second.readSessionCookie(jar)]).toEqual(['one', 'two']);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(SECRETS_DIR, { recursive: true, force: true });
    }
  });
});
