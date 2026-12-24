/**
 * This bot's side of `@soma/llmux`: the settings start from its config and live in `DATA_DIR/auth-runtime.json`, and
 * the admin client and the per-person keys follow them live.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: { auth: { llmux: { baseUrl: 'http://localhost:3456', apiKey: 'from-env' } } },
}));

import { DATA_DIR } from '../../env-paths';
import { getLlmuxSettings, resetAuthRuntimeForTests, setLlmuxSettings } from '../auth-runtime';
import { fetchLlmuxStatus } from '../llmux-client';
import { ensureTenantKey, resetLlmuxTenantKeysForTests } from '../llmux-tenant-keys';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("the bot's llmux wiring", () => {
  let dir: string;
  let requests: Array<{ url: string; key: string }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmux-wiring-'));
    vi.stubEnv('DATA_DIR', dir);
    resetAuthRuntimeForTests();
    resetLlmuxTenantKeysForTests();
    requests = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        requests.push({ url, key: init.headers['x-api-key'] });
        if (url.endsWith('/llmux/keys')) return json({ keys: [] });
        if (url.endsWith('/llmux/keys/new')) return json({ id: 'k-1', key: 'lmk-1', key_prefix: 'lmk-' });
        return json({ current: null, accounts: [] });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetAuthRuntimeForTests();
    resetLlmuxTenantKeysForTests();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join(DATA_DIR, 'llmux-tenant-keys.json'), { force: true });
  });

  it('starts from the config and keeps a change in DATA_DIR/auth-runtime.json', () => {
    expect(getLlmuxSettings()).toEqual({ baseUrl: 'http://localhost:3456', apiKey: 'from-env' });
    setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'auth-runtime.json'), 'utf-8')).llmux).toEqual({
      baseUrl: 'http://10.0.0.5:3456',
      apiKey: 'from-env',
    });
  });

  it("an admin's change reaches the admin client and the per-person keys at once", async () => {
    setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456', apiKey: 'admin-key' });
    await fetchLlmuxStatus();
    await expect(ensureTenantKey('U1')).resolves.toEqual({ secret: 'lmk-1', baseUrl: 'http://10.0.0.5:3456' });
    expect(requests).toEqual([
      { url: 'http://10.0.0.5:3456/llmux/status', key: 'admin-key' },
      { url: 'http://10.0.0.5:3456/llmux/keys', key: 'admin-key' },
      { url: 'http://10.0.0.5:3456/llmux/keys/new', key: 'admin-key' },
    ]);
    expect(fs.existsSync(path.join(DATA_DIR, 'llmux-tenant-keys.json'))).toBe(true);
  });
});
