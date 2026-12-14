/**
 * W13 — viewing the `auth` card never issues an llmux key. Real auth runtime,
 * real tenant-key store, real llmux client; only `fetch` is stubbed, so every
 * request the render makes is on the record.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Not under test here; both pull the legacy CCT stack.
vi.mock('../cct-topic', () => ({ renderCctCard: vi.fn() }));
vi.mock('../../../../token-manager', () => ({ getTokenManager: vi.fn() }));

import { resetAuthRuntimeForTests, setAuthMode, setLlmuxSettings } from '../../../../auth/auth-runtime';
import { resetLlmuxTenantKeysForTests } from '../../../../auth/llmux-tenant-keys';
import { renderAuthCard } from '../auth-topic';

const LOCAL = 'http://localhost:3456';
const NOW_SECS = 1_900_000_000;

const STATUS = {
  version: '0.3.0',
  uptime_secs: 60,
  port: 3456,
  current: 'claude-a',
  accounts: [{ name: 'claude-a', type: 'oauth', group: 'claude', status: 'active', order: 1 }],
};

const ME = {
  key: { id: 'k-1', name: 'Has (U0HAS)' },
  order: [
    {
      pool: 'key:k-1',
      label: 'Has (U0HAS)',
      mode: 'default',
      members: [
        {
          label: 'claude #1',
          group: 'claude',
          plan: null,
          used: 0.5,
          resets_at: NOW_SECS + 3_600,
          state: 'active',
          current: true,
          until: null,
        },
      ],
    },
  ],
  last_served: null,
};

function ok(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('auth card — viewing never issues a key (W13)', () => {
  let dir: string;
  let storePath: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-my-pools-'));
    storePath = path.join(dir, 'llmux-tenant-keys.json');
    resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
    resetLlmuxTenantKeysForTests(storePath);
    setLlmuxSettings({ baseUrl: LOCAL, apiKey: 'admin-key' });
    setAuthMode('llmux');
    fetchMock = vi.fn(async (url: string) => {
      if (url === `${LOCAL}/llmux/status`) return ok(STATUS);
      if (url === `${LOCAL}/llmux/me`) return ok(ME);
      return ok({ type: 'error', error: { message: 'unexpected' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetAuthRuntimeForTests();
    resetLlmuxTenantKeysForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const urls = () => fetchMock.mock.calls.map((call) => String(call[0]));

  it('a person with no key yet: their DM card asks llmux only for the status — no /llmux/keys/new', async () => {
    const card = await renderAuthCard({ userId: 'U0NEW', issuedAt: Date.now(), channel: 'D0NEW' });
    expect(urls()).toEqual([`${LOCAL}/llmux/status`]);
    expect(urls().some((url) => url.includes('/llmux/keys'))).toBe(false);
    expect(fs.existsSync(storePath)).toBe(false);
    expect(JSON.stringify(card.blocks)).toContain('아직 llmux 키가 없습니다 — 첫 작업 때 발급됩니다.');
  });

  it('a person whose key is stored: /llmux/me with that key, and still nothing issued', async () => {
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 2,
        tenants: {
          U0HAS: {
            [LOCAL]: {
              id: 'k-1',
              secret: 'lmk-stored-1',
              keyPrefix: 'lmk-stor',
              name: 'Has (U0HAS)',
              baseUrl: LOCAL,
              issuedAtMs: 1,
            },
          },
        },
      }),
    );
    resetLlmuxTenantKeysForTests(storePath);
    const card = await renderAuthCard({ userId: 'U0HAS', issuedAt: Date.now(), channel: 'D0HAS' });
    expect(urls().sort()).toEqual([`${LOCAL}/llmux/me`, `${LOCAL}/llmux/status`]);
    const me = fetchMock.mock.calls.find((call) => String(call[0]).endsWith('/llmux/me'));
    expect((me?.[1] as RequestInit).headers).toMatchObject({ 'x-api-key': 'lmk-stored-1' });
    const text = JSON.stringify(card.blocks);
    expect(text).toContain('*1. Has (U0HAS)*');
    expect(text).not.toContain('lmk-stored-1');
  });
});
