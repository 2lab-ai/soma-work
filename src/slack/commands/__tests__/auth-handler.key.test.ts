import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthHandler } from '../auth-handler';
import type { CommandContext } from '../types';

vi.mock('../../../auth/auth-runtime', () => ({
  getLlmuxAdminKey: () => 'admin-key',
  getLlmuxSettings: () => ({ baseUrl: 'http://localhost:3456', apiKey: 'shared' }),
}));

// ── tenant key issuance ──────────────────────────────────────────────────────
const ensureTenantKey = vi.fn();
const describeTenantKey = vi.fn();
const rotateTenantKey = vi.fn();
const checkTenantKey = vi.fn();
vi.mock('../../../auth/llmux-tenant-keys', () => ({
  ensureTenantKey: (...args: unknown[]) => ensureTenantKey(...args),
  describeTenantKey: (...args: unknown[]) => describeTenantKey(...args),
  rotateTenantKey: (...args: unknown[]) => rotateTenantKey(...args),
  checkTenantKey: (...args: unknown[]) => checkTenantKey(...args),
}));

// Advertised address: real DM renderer, controllable address resolution.
const advertisedLlmuxBaseUrl = vi.fn();
vi.mock('@soma/llmux/advertised-address', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@soma/llmux/advertised-address')>()),
  advertisedLlmuxBaseUrl: (...args: unknown[]) => advertisedLlmuxBaseUrl(...args),
}));

// W13: the DM lists the person's pools, read with the key the DM carries.
const fetchMyPools = vi.fn();
vi.mock('../../../auth/llmux-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../auth/llmux-client')>()),
  fetchMyPools: (...args: unknown[]) => fetchMyPools(...args),
}));

const ME = {
  key: { id: 'k-1', name: 'Z (U123)' },
  order: [
    {
      pool: 'key:k-1',
      label: 'Z (U123)',
      mode: 'default',
      members: [
        {
          label: 'claude #1',
          group: 'claude',
          plan: 'max20',
          used: 0.4,
          resets_at: null,
          state: 'active',
          current: true,
          until: null,
        },
      ],
    },
    { pool: 'shared', label: 'global', mode: 'default', members: [] },
  ],
  last_served: null,
};

// auth card render is irrelevant here but the module imports it
vi.mock('../../z/topics/auth-topic', () => ({
  renderAuthCard: vi.fn(async () => ({ text: 'card', blocks: [] })),
}));

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext & {
  saidTexts: string[];
} {
  const saidTexts: string[] = [];
  return {
    user: 'U123',
    channel: 'C999',
    threadTs: '111.222',
    text: 'key',
    say: vi.fn(async (msg: { text: string }) => {
      saidTexts.push(msg.text);
      return {};
    }),
    saidTexts,
    ...overrides,
  } as CommandContext & { saidTexts: string[] };
}

function makeDeps() {
  return {
    slackApi: {
      openDmChannel: vi.fn(async (_userId: string) => 'D555'),
      postMessage: vi.fn(async (_channel: string, _text: string, _options?: unknown) => ({ ts: '1.2' })),
    },
    userSettingsStore: {
      getUserSettings: vi.fn(() => ({ slackName: 'Z', email: 'z@2lab.ai' })),
      // An admin turned this user's key access on (the dashboard's Claude Code 키 tab) — off by default.
      getLlmuxKeyAccess: vi.fn((_userId: string) => true),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  ensureTenantKey.mockResolvedValue({ secret: 'lmk-secret-1', baseUrl: 'http://localhost:3456' });
  rotateTenantKey.mockResolvedValue({ ok: true, lease: { secret: 'lmk-rotated-2', baseUrl: 'http://localhost:3456' } });
  advertisedLlmuxBaseUrl.mockResolvedValue('http://10.0.0.5:3456');
  checkTenantKey.mockResolvedValue('valid');
  fetchMyPools.mockResolvedValue({ kind: 'ok', me: ME });
  describeTenantKey.mockReturnValue({
    id: 'k-1',
    keyPrefix: 'lmk-secr',
    name: 'Z (U123)',
    issuedAtMs: 1,
    baseUrl: 'http://localhost:3456',
  });
});

describe('AuthHandler — `key` (personal llmux key DM)', () => {
  it('canHandle accepts `key` and `auth key`', () => {
    const handler = new AuthHandler(makeDeps());
    expect(handler.canHandle('key')).toBe(true);
    expect(handler.canHandle('auth key')).toBe(true);
  });

  it('DMs the requesting user their key + usage guide, never posting the secret to the channel', async () => {
    const deps = makeDeps();
    const handler = new AuthHandler(deps);
    const ctx = makeCtx();

    const result = await handler.execute(ctx);

    expect(result.handled).toBe(true);
    expect(ensureTenantKey).toHaveBeenCalledWith('U123', { name: 'Z', email: 'z@2lab.ai' });
    expect(deps.slackApi.openDmChannel).toHaveBeenCalledWith('U123');
    const [dmChannel, dmText] = deps.slackApi.postMessage.mock.calls[0];
    expect(dmChannel).toBe('D555');
    expect(dmText).toContain('lmk-secret-1');
    expect(dmText).toContain("export ANTHROPIC_BASE_URL='");
    expect(dmText).toContain("export ANTHROPIC_API_KEY='lmk-secret-1'");
    expect(dmText).toContain("OPENAI_API_KEY='lmk-secret-1'");
    expect(dmText).toContain('OPENAI_BASE_URL=');
    expect(ctx.saidTexts.join('\n')).toContain('Claude Code / Codex');
    // channel-side reply exists but must not leak the secret
    expect(ctx.saidTexts.join('\n')).not.toContain('lmk-secret-1');
    expect(ctx.saidTexts.length).toBeGreaterThan(0);
  });

  it('skips the channel-side confirmation when invoked from the DM itself', async () => {
    const deps = makeDeps();
    const handler = new AuthHandler(deps);
    const ctx = makeCtx({ channel: 'D555' });

    await handler.execute(ctx);

    expect(deps.slackApi.postMessage).toHaveBeenCalled();
    expect(ctx.saidTexts).toHaveLength(0);
  });

  it('reports issuance failure without leaking anything (ensureTenantKey → null)', async () => {
    ensureTenantKey.mockResolvedValue(null);
    const deps = makeDeps();
    const handler = new AuthHandler(deps);
    const ctx = makeCtx();

    await handler.execute(ctx);

    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
    expect(ctx.saidTexts.join('\n')).toMatch(/실패|fail/i);
  });

  it('a failed DM send is contained: constant channel reply, no thrown secret-bearing error', async () => {
    const deps = makeDeps();
    deps.slackApi.postMessage.mockRejectedValue(new Error('channel_not_found'));
    const handler = new AuthHandler(deps);
    const ctx = makeCtx();

    const result = await handler.execute(ctx);

    expect(result.handled).toBe(true);
    const said = ctx.saidTexts.join('\n');
    expect(said).toMatch(/DM 발송에 실패/);
    expect(said).not.toContain('lmk-secret-1');
  });

  it('non-admin users can use it (no admin gate)', async () => {
    // makeCtx user U123 is not in adminUsers (config empty in tests)
    const deps = makeDeps();
    const handler = new AuthHandler(deps);
    const ctx = makeCtx();
    const result = await handler.execute(ctx);
    expect(result.handled).toBe(true);
    expect(deps.slackApi.postMessage).toHaveBeenCalled();
  });
});

describe('AuthHandler — `key` / `key rotate` need key access an admin turned on', () => {
  for (const text of ['key', 'auth key', 'key rotate', 'auth key rotate']) {
    it(`\`${text}\` with access off: no key is issued, rotated or DMed; the user is told an admin turns it on`, async () => {
      const deps = makeDeps();
      deps.userSettingsStore.getLlmuxKeyAccess.mockReturnValue(false);
      const ctx = makeCtx({ text });

      const result = await new AuthHandler(deps).execute(ctx);

      expect(result.handled).toBe(true);
      expect(deps.userSettingsStore.getLlmuxKeyAccess).toHaveBeenCalledWith('U123');
      expect(ensureTenantKey).not.toHaveBeenCalled();
      expect(rotateTenantKey).not.toHaveBeenCalled();
      expect(checkTenantKey).not.toHaveBeenCalled();
      expect(deps.slackApi.openDmChannel).not.toHaveBeenCalled();
      expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
      const said = ctx.saidTexts.join('\n');
      expect(said).toContain('관리자');
      expect(said).toContain('Claude Code 키');
    });
  }

  it('with no settings store wired the answer is no (fail closed)', async () => {
    const deps = makeDeps();
    const ctx = makeCtx();

    await new AuthHandler({ slackApi: deps.slackApi }).execute(ctx);

    expect(ensureTenantKey).not.toHaveBeenCalled();
    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
  });

  for (const text of ['key', 'key rotate']) {
    it(`\`${text}\`: switched off while the key was being issued or rotated — the key is not DMed`, async () => {
      const deps = makeDeps();
      // On when the command starts; an admin switches the person off before the DM goes out.
      deps.userSettingsStore.getLlmuxKeyAccess.mockReturnValueOnce(true).mockReturnValue(false);
      const ctx = makeCtx({ text });

      await new AuthHandler(deps).execute(ctx);

      expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
      const said = ctx.saidTexts.join('\n');
      expect(said).toContain('Claude Code 키');
      expect(said).not.toContain('lmk-');
    });
  }

  it('with access on, `key rotate` still rotates and DMs only the new key', async () => {
    const deps = makeDeps();
    const ctx = makeCtx({ text: 'key rotate' });

    await new AuthHandler(deps).execute(ctx);

    expect(rotateTenantKey).toHaveBeenCalledWith('U123', { name: 'Z', email: 'z@2lab.ai' });
    expect(deps.slackApi.postMessage.mock.calls[0][1]).toContain('lmk-rotated-2');
  });
});

describe('AuthHandler — `key` never DMs a key llmux no longer accepts', () => {
  it('a key rotated outside soma-work is NOT sent; the user is told to run `key rotate`', async () => {
    checkTenantKey.mockResolvedValue('stale');
    const deps = makeDeps();
    const handler = new AuthHandler(deps);
    const ctx = makeCtx();

    await handler.execute(ctx);

    expect(checkTenantKey).toHaveBeenCalledWith('U123');
    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
    const said = ctx.saidTexts.join('\n');
    expect(said).toContain('key rotate');
    expect(said).not.toContain('lmk-secret-1');
    expect(rotateTenantKey).not.toHaveBeenCalled();
  });

  it('a key an admin revoked is NOT sent and the user is sent to the admin, not to `key rotate`', async () => {
    checkTenantKey.mockResolvedValue('revoked');
    const deps = makeDeps();
    const ctx = makeCtx();

    await new AuthHandler(deps).execute(ctx);

    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
    const said = ctx.saidTexts.join('\n');
    expect(said).toMatch(/관리자/);
    expect(said).not.toContain('lmk-secret-1');
  });

  it('still DMs the key when llmux cannot be asked (`unknown`)', async () => {
    checkTenantKey.mockResolvedValue('unknown');
    const deps = makeDeps();
    const handler = new AuthHandler(deps);

    await handler.execute(makeCtx());

    expect(deps.slackApi.postMessage.mock.calls[0][1]).toContain('lmk-secret-1');
  });

  it('the DM no longer promises that plain `key` returns a key rotated by an admin', async () => {
    const deps = makeDeps();
    await new AuthHandler(deps).execute(makeCtx());
    const dmText = deps.slackApi.postMessage.mock.calls[0][1] as string;
    expect(dmText).toContain('`key rotate`');
    expect(dmText).not.toContain('`key`를 다시 호출하면 새 키를 받습니다');
  });
});

describe('AuthHandler — `key rotate` (revoke the old key, DM a new one)', () => {
  it('canHandle accepts `key rotate` and `auth key rotate`', () => {
    const handler = new AuthHandler(makeDeps());
    expect(handler.canHandle('key rotate')).toBe(true);
    expect(handler.canHandle('auth key rotate')).toBe(true);
  });

  it('rotates the caller’s key and DMs ONLY the new secret, saying the old one is dead', async () => {
    const deps = makeDeps();
    const handler = new AuthHandler(deps);
    const ctx = makeCtx({ text: 'key rotate' });

    const result = await handler.execute(ctx);

    expect(result.handled).toBe(true);
    expect(rotateTenantKey).toHaveBeenCalledWith('U123', { name: 'Z', email: 'z@2lab.ai' });
    expect(ensureTenantKey).not.toHaveBeenCalled();
    const [dmChannel, dmText] = deps.slackApi.postMessage.mock.calls[0];
    expect(dmChannel).toBe('D555');
    expect(dmText).toContain("export ANTHROPIC_API_KEY='lmk-rotated-2'");
    expect(dmText).not.toContain('lmk-secret-1');
    expect(dmText).toMatch(/이전 키.*(폐기|무효)/);
    const said = ctx.saidTexts.join('\n');
    expect(said).toMatch(/새 키|교체/);
    expect(said).not.toContain('lmk-rotated-2');
  });

  it.each([
    ['key', 'lmk-secret-1'],
    ['key rotate', 'lmk-rotated-2'],
  ])('`%s`: a key the bot could not save is still sent — it is the only copy — and both messages say so', async (text, secret) => {
    const lease = { secret, baseUrl: 'http://localhost:3456', unsaved: true };
    ensureTenantKey.mockResolvedValue(lease);
    rotateTenantKey.mockResolvedValue({ ok: true, lease });
    const deps = makeDeps();
    const ctx = makeCtx({ text });
    await new AuthHandler(deps).execute(ctx);
    const dmText = deps.slackApi.postMessage.mock.calls[0][1];
    expect(dmText).toContain(secret);
    expect(dmText).toContain('저장하지 못했습니다');
    expect(dmText).toContain('`key rotate`로 새 키');
    const said = ctx.saidTexts.join('\n');
    expect(said).toContain('저장하지 못했습니다');
    expect(said).not.toContain(secret);
  });

  it('a saved key says nothing about saving', async () => {
    const deps = makeDeps();
    const ctx = makeCtx({ text: 'key rotate' });
    await new AuthHandler(deps).execute(ctx);
    expect(deps.slackApi.postMessage.mock.calls[0][1] + ctx.saidTexts.join('\n')).not.toContain('저장하지 못했');
  });

  it('works for non-admin users (it is their own key)', async () => {
    const deps = makeDeps();
    await new AuthHandler(deps).execute(makeCtx({ text: 'key rotate', user: 'U999' }));
    expect(rotateTenantKey).toHaveBeenCalledWith('U999', expect.anything());
    expect(deps.slackApi.postMessage).toHaveBeenCalled();
  });

  it('refuses to rotate a key an admin revoked (no DM, points to the admin)', async () => {
    rotateTenantKey.mockResolvedValue({ ok: false, reason: 'revoked' });
    const deps = makeDeps();
    const ctx = makeCtx({ text: 'key rotate' });

    await new AuthHandler(deps).execute(ctx);

    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
    expect(ctx.saidTexts.join('\n')).toMatch(/관리자/);
  });

  it('does NOT rotate when no address can be advertised — the old key is not killed for nothing', async () => {
    advertisedLlmuxBaseUrl.mockResolvedValue(null);
    const deps = makeDeps();
    const ctx = makeCtx({ text: 'key rotate' });

    await new AuthHandler(deps).execute(ctx);

    expect(rotateTenantKey).not.toHaveBeenCalled();
    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
    expect(ctx.saidTexts.join('\n')).toContain('LLMUX_ADVERTISED_BASE_URL');
  });

  it('reports a failed rotation without a DM (old key untouched)', async () => {
    rotateTenantKey.mockResolvedValue({ ok: false, reason: 'failed' });
    const deps = makeDeps();
    const ctx = makeCtx({ text: 'key rotate' });

    await new AuthHandler(deps).execute(ctx);

    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
    expect(ctx.saidTexts.join('\n')).toMatch(/실패/);
  });

  it('a failed DM after a successful rotation says the old key is gone and `key` fetches the new one — never the secret', async () => {
    const deps = makeDeps();
    deps.slackApi.postMessage.mockRejectedValue(new Error('channel_not_found'));
    const ctx = makeCtx({ text: 'key rotate' });

    await new AuthHandler(deps).execute(ctx);

    const said = ctx.saidTexts.join('\n');
    expect(said).toMatch(/DM 발송에 실패/);
    expect(said).toMatch(/이전 키는 이미 폐기/);
    expect(said).toContain('`key`');
    expect(said).not.toContain('lmk-rotated-2');
  });
});

describe('AuthHandler — `auth` card surface (W13)', () => {
  it("renders the card for the sender with the channel it goes to (pools only in the sender's DM)", async () => {
    const { renderAuthCard } = await import('../../z/topics/auth-topic');
    await new AuthHandler(makeDeps()).execute(makeCtx({ text: 'auth', channel: 'D555' }));
    expect(renderAuthCard).toHaveBeenCalledWith(expect.objectContaining({ userId: 'U123', channel: 'D555' }));
  });
});

describe("AuthHandler — `key` DM lists the person's pools (W13 / T5)", () => {
  const dmOf = (deps: ReturnType<typeof makeDeps>): string =>
    String(deps.slackApi.postMessage.mock.calls[0]?.[1] ?? '');

  it("reads the pools with the DM's own key at the daemon that issued it, and shows them under the key details", async () => {
    const deps = makeDeps();
    await new AuthHandler(deps).execute(makeCtx());
    // The lease's daemon (loopback here), never the advertised address.
    // A short timeout: the DM (and, after `key rotate`, the only copy of the new key) waits on this read.
    expect(fetchMyPools).toHaveBeenCalledWith('http://localhost:3456', 'lmk-secret-1', { timeoutMs: 2_000 });
    const dm = dmOf(deps);
    const server = dm.indexOf('• 서버:');
    const pools = dm.indexOf('*내 구독 풀*');
    expect(pools).toBeGreaterThan(server);
    expect(pools).toBeLessThan(dm.indexOf('*로컬에서 Claude Code 실행하기*'));
    expect(dm).toContain('*1. Z (U123)* · 방식 default · 구독 1개');
    expect(dm).toContain('▶ *claude #1* (max20) · 사용 중 · 남은 60%');
    expect(dm).toContain('*2. global* · 방식 default · 구독 없음');
    expect(dm).toContain('마지막 처리: 아직 없음');
  });

  it('`key rotate` reads them with the NEW key', async () => {
    const deps = makeDeps();
    await new AuthHandler(deps).execute(makeCtx({ text: 'key rotate' }));
    expect(fetchMyPools).toHaveBeenCalledWith('http://localhost:3456', 'lmk-rotated-2', { timeoutMs: 2_000 });
    expect(dmOf(deps)).toContain('*내 구독 풀*');
  });

  it('a daemon without /llmux/me: the key still goes out, with one line saying why', async () => {
    fetchMyPools.mockResolvedValue({ kind: 'unsupported' });
    const deps = makeDeps();
    await new AuthHandler(deps).execute(makeCtx());
    const dm = dmOf(deps);
    expect(dm).toContain('lmk-secret-1');
    expect(dm).not.toContain('*내 구독 풀*');
    expect(dm).toContain('이 llmux는 풀 보기를 지원하지 않습니다.');
  });

  it('a failed pool read never blocks the key DM', async () => {
    fetchMyPools.mockRejectedValue(new Error('llmux unreachable at http://localhost:3456 (x)'));
    const deps = makeDeps();
    await new AuthHandler(deps).execute(makeCtx());
    const dm = dmOf(deps);
    expect(dm).toContain('lmk-secret-1');
    expect(dm).toContain('구독 풀을 불러오지 못했습니다.');
  });

  it('no key access: no pool read either', async () => {
    const deps = makeDeps();
    deps.userSettingsStore.getLlmuxKeyAccess.mockReturnValue(false);
    await new AuthHandler(deps).execute(makeCtx());
    expect(fetchMyPools).not.toHaveBeenCalled();
    expect(deps.slackApi.postMessage).not.toHaveBeenCalled();
  });
});
