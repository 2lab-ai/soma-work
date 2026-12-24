import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLlmuxClient, LlmuxClientError } from '../client';
import { isLoopbackBaseUrl } from '../settings';

// Control-plane calls now authenticate with the ADMIN key (llmux requires one
// even on loopback since it went multi-tenant), so the client reads
// `adminKey()` rather than the data-plane `apiKey`. The real resolver
// is destination-aware; this double stands in for "loopback target → local
// admin key, off-host target → placeholder only".
const adminKeyMock = vi.fn((target?: string) => {
  return target === undefined || isLoopbackBaseUrl(target) ? 'admin-key' : 'llmux-local';
});

const {
  addLlmuxAccount,
  fetchLlmuxModels,
  fetchLlmuxStatus,
  fetchMyPools,
  isLlmuxUp,
  removeLlmuxAccount,
  setLlmuxSaveMode,
  switchLlmuxAccount,
} = createLlmuxClient({
  connection: {
    settings: () => ({ baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' }),
    adminKey: adminKeyMock,
  },
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
});

const STATUS_DOC = {
  version: '0.2.11',
  pid: 1,
  uptime_secs: 120,
  port: 3456,
  email_anonymous: false,
  current: 'claude:me@example.com',
  current_by_group: { claude: 'claude:me@example.com' },
  accounts: [
    {
      name: 'claude:me@example.com',
      type: 'oauth',
      group: 'claude',
      status: 'active',
      order: 1,
      blocked: null,
      seven_day: { utilization: 0.2, resets_at: 1_900_400_000, resets_in_secs: 400_000 },
      in_flight: 0,
      totals: { requests: 10, input_tokens: 100, output_tokens: 50 },
    },
  ],
};

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('llmux client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetchLlmuxStatus GETs /llmux/status with the admin x-api-key header', async () => {
    fetchMock.mockResolvedValue(okResponse(STATUS_DOC));
    const status = await fetchLlmuxStatus();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3456/llmux/status',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ 'x-api-key': 'admin-key' }),
      }),
    );
    expect(status.current).toBe('claude:me@example.com');
    expect(status.accounts).toHaveLength(1);
    expect(status.accounts[0].seven_day?.utilization).toBe(0.2);
  });

  it('honors a baseUrl override (Settings modal candidate probe)', async () => {
    fetchMock.mockResolvedValue(okResponse(STATUS_DOC));
    await fetchLlmuxStatus({ baseUrl: 'http://10.1.1.1:9999/' });
    expect(fetchMock.mock.calls[0][0]).toBe('http://10.1.1.1:9999/llmux/status');
  });

  it('resolves the admin credential against the OVERRIDE target, not the live setting', async () => {
    // Live setting is loopback here; probing a candidate on another host must
    // not carry this machine's llmux admin key off-box.
    adminKeyMock.mockClear();
    // Fresh Response per call — a Response body is single-read.
    fetchMock.mockImplementation(async () => okResponse(STATUS_DOC));
    await fetchLlmuxStatus({ baseUrl: 'http://10.1.1.1:9999/' });
    expect(adminKeyMock).toHaveBeenCalledWith('http://10.1.1.1:9999');
    expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('llmux-local');

    await fetchLlmuxStatus();
    expect(adminKeyMock).toHaveBeenLastCalledWith('http://localhost:3456');
    expect(fetchMock.mock.calls[1][1].headers['x-api-key']).toBe('admin-key');
  });

  it('switchLlmuxAccount POSTs the account body and surfaces 409 refusals', async () => {
    fetchMock.mockResolvedValue(okResponse({ ok: true, current: 'claude:b@example.com' }));
    const result = await switchLlmuxAccount('claude:b@example.com');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3456/llmux/switch',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ account: 'claude:b@example.com' }) }),
    );
    expect(result.current).toBe('claude:b@example.com');

    // Fresh Response per call — a Response body is single-read.
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ type: 'error', error: { type: 'x', message: 'switch refused: cooldown' } }), {
          status: 409,
        }),
    );
    await expect(switchLlmuxAccount('claude:c@example.com')).rejects.toThrowError(/switch refused: cooldown/);
    await expect(switchLlmuxAccount('claude:c@example.com')).rejects.toMatchObject({ status: 409 });
  });

  it('addLlmuxAccount omits name when not provided', async () => {
    fetchMock.mockImplementation(async () => okResponse({ ok: true, name: 'api-1', type: 'apikey', added: true }));
    await addLlmuxAccount({ apiKey: 'sk-ant-api03-xyz' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ api_key: 'sk-ant-api03-xyz' });
    await addLlmuxAccount({ apiKey: 'sk-ant-api03-xyz', name: 'work' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ api_key: 'sk-ant-api03-xyz', name: 'work' });
  });

  it('removeLlmuxAccount always sends confirm:true (llmux refuses silent deletes)', async () => {
    fetchMock.mockResolvedValue(okResponse({ ok: true }));
    await removeLlmuxAccount('api-1');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ name: 'api-1', confirm: true });
  });

  it('setLlmuxSaveMode POSTs the cutoff, or null for off, and returns the mode llmux answers with', async () => {
    const on = { ok: true, save_mode: { active: true, until: 1_900_000_000 } };
    fetchMock.mockImplementation(async () => okResponse(on));
    await expect(setLlmuxSaveMode(1_900_000_000)).resolves.toEqual(on);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://localhost:3456/llmux/save-mode',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ until: 1_900_000_000 }) }),
    );
    await setLlmuxSaveMode(null);
    expect(JSON.parse(fetchMock.mock.lastCall?.[1].body)).toEqual({ until: null });
  });

  describe('fetchLlmuxModels', () => {
    it('GETs /llmux/models and drops the entries without an id', async () => {
      const models = [{ id: 'm-1' }, { id: ' ' }, { name: 'no id' }, null, 'm-2', { id: 'm-3', extra: 1 }];
      fetchMock.mockImplementation(async () => okResponse({ models }));
      await expect(fetchLlmuxModels()).resolves.toEqual([{ id: 'm-1' }, { id: 'm-3', extra: 1 }]);
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:3456/llmux/models');
    });

    it('an empty list is an empty catalog', async () => {
      fetchMock.mockImplementation(async () => okResponse({ models: [] }));
      await expect(fetchLlmuxModels()).resolves.toEqual([]);
    });

    it.each([
      [{}],
      [null],
      [[]],
      [{ models: null }],
      [{ models: { 'm-1': {} } }],
      [{ models: [{ name: 'no id' }, null] }],
    ])('a 200 that is not a catalog (%j) is an error, not an empty one', async (body) => {
      fetchMock.mockImplementation(async () => okResponse(body));
      await expect(fetchLlmuxModels()).rejects.toBeInstanceOf(LlmuxClientError);
    });
  });

  it('network failure surfaces as LlmuxClientError with the base URL', async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(fetchLlmuxStatus()).rejects.toBeInstanceOf(LlmuxClientError);
    await expect(fetchLlmuxStatus()).rejects.toThrowError(/unreachable at http:\/\/localhost:3456/);
  });

  it('that error does not repeat a login or a query of the address', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const error = await fetchLlmuxStatus({ baseUrl: 'http://bot:s3cret@llmux.example.test:3456' }).catch((e) => e);
    expect(error.message).toBe('llmux unreachable at http://llmux.example.test:3456 (ECONNREFUSED)');
  });

  it('isLlmuxUp returns false instead of throwing', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(isLlmuxUp()).resolves.toBe(false);
    fetchMock.mockImplementation(async () => okResponse(STATUS_DOC));
    await expect(isLlmuxUp()).resolves.toBe(true);
  });
});

/** `GET /llmux/me` as llmux answers a non-admin key (T4 output shape). */
const ME_DOC = {
  key: { id: 'k-1', name: 'Z' },
  order: [
    {
      pool: 'key:k-1',
      label: 'Z',
      mode: 'default',
      members: [
        {
          label: 'claude #1',
          group: 'claude',
          plan: 'max20',
          used: 0.25,
          resets_at: 1_900_172_800,
          state: 'active',
          current: true,
          until: 1_900_003_600,
        },
      ],
    },
    { pool: 'shared', label: 'global', mode: 'default', members: [] },
  ],
  last_served: { at: 1_899_999_970, group: 'claude', pool_label: 'Z', member: 'claude #1' },
};

describe('llmux-client fetchMyPools (GET /llmux/me, the user key)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    adminKeyMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the user's own key as x-api-key to the given daemon, never the admin key", async () => {
    fetchMock.mockImplementation(async () => okResponse(ME_DOC));
    const result = await fetchMyPools('http://localhost:3456/', 'lmk-user-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:3456/llmux/me');
    expect(init.method).toBe('GET');
    expect(init.headers['x-api-key']).toBe('lmk-user-1');
    expect(init.headers.authorization).toBeUndefined();
    expect(adminKeyMock).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'ok', me: ME_DOC });
  });

  it('refuses an empty key without a request (no admin-key fallback)', async () => {
    fetchMock.mockImplementation(async () => okResponse(ME_DOC));
    await expect(fetchMyPools('http://localhost:3456', '')).rejects.toBeInstanceOf(LlmuxClientError);
    await expect(fetchMyPools('http://localhost:3456', '   ')).rejects.toBeInstanceOf(LlmuxClientError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(adminKeyMock).not.toHaveBeenCalled();
  });

  it('404 (a daemon without /llmux/me) reads as unsupported, not an error', async () => {
    fetchMock.mockImplementation(async () => new Response('Not Found', { status: 404 }));
    await expect(fetchMyPools('http://localhost:3456', 'lmk-user-1')).resolves.toEqual({ kind: 'unsupported' });
  });

  it("403 (an older daemon's admin gate in front of every /llmux/* path) also reads as unsupported", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: 'admin credential required for llmux control endpoints' },
          }),
          { status: 403 },
        ),
    );
    await expect(fetchMyPools('http://localhost:3456', 'lmk-user-1')).resolves.toEqual({ kind: 'unsupported' });
  });

  it('any other 403 (a key the daemon treats as keyless — unknown on loopback) throws with the status', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'authentication_error',
              message: 'GET /llmux/me describes a client key; send an issued key (x-api-key)',
            },
          }),
          { status: 403 },
        ),
    );
    const err = await fetchMyPools('http://localhost:3456', 'lmk-user-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmuxClientError);
    expect((err as LlmuxClientError).status).toBe(403);
  });

  it('401 (revoked/suspended key) throws with the status, and the key never reaches the message', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ type: 'error', error: { message: 'client key revoked' } }), { status: 401 }),
    );
    const err = await fetchMyPools('http://localhost:3456', 'lmk-user-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmuxClientError);
    expect((err as LlmuxClientError).status).toBe(401);
    expect((err as Error).message).not.toContain('lmk-user-1');
    expect(adminKeyMock).not.toHaveBeenCalled();
  });

  it('a pool that is none is a malformed answer, not a shorter list', async () => {
    fetchMock.mockResolvedValue(okResponse({ tenant: 't', order: [null] }));
    await expect(fetchMyPools('http://localhost:3456', 'lmk-user')).rejects.toThrow(LlmuxClientError);
  });

  it('a 200 without an order list is a malformed answer (LlmuxClientError)', async () => {
    fetchMock.mockImplementation(async () => okResponse({ key: { id: 'k-1', name: 'Z' } }));
    await expect(fetchMyPools('http://localhost:3456', 'lmk-user-1')).rejects.toBeInstanceOf(LlmuxClientError);
  });

  it('network failure surfaces as LlmuxClientError without the key', async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error('ECONNREFUSED');
    });
    const err = await fetchMyPools('http://localhost:3456', 'lmk-user-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmuxClientError);
    expect((err as Error).message).toMatch(/unreachable at http:\/\/localhost:3456/);
    expect((err as Error).message).not.toContain('lmk-user-1');
  });
});
