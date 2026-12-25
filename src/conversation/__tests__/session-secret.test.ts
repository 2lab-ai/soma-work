/** The key that signs dashboard sign-ins when the operator set none. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECRETS_DIR } from '../../env-paths';
import { listSecrets } from '../../secrets/secret-admin-store';

const FILE = path.join(SECRETS_DIR, '.dashboard-session-key');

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

  it('a store that cannot be written still gives one key for this run', async () => {
    fs.writeFileSync(SECRETS_DIR, 'not a folder');
    const secret = await fresh();
    expect(secret()).toMatch(/^[0-9a-f]{64}$/);
    expect(secret()).toBe(secret());
  });

  it('is not one of the secrets an admin manages', async () => {
    (await fresh())();
    expect(listSecrets(SECRETS_DIR)).toEqual([]);
  });
});

describe('the sign-in cookie of an install that set no key', () => {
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
