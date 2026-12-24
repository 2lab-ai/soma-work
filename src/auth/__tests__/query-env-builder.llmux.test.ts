import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildQueryEnv, setQueryEnvAdditional } from '../query-env-builder';

vi.mock('../../config', () => ({
  config: {
    auth: {
      llmux: { baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' },
    },
  },
  LLMUX_PLACEHOLDER_API_KEY: 'llmux-local',
}));

import { resetAuthRuntimeForTests, setLlmuxSettings } from '../auth-runtime';

describe('buildQueryEnv — llmux', () => {
  let originalOauth: string | undefined;
  let originalBaseUrl: string | undefined;

  beforeEach(() => {
    originalOauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    // Pre-seed an inherited OAuth token to prove it is SUPPRESSED —
    // otherwise Claude Code would prefer the OAuth token over the API key and
    // silently bypass the proxy.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'INHERITED-OAUTH-TOKEN';
    // The "does NOT mutate process.env" case reads ANTHROPIC_BASE_URL, which a
    // developer machine pointed at a local llmux legitimately exports. Clear it
    // for the duration so the assertion measures buildQueryEnv, not the host.
    originalBaseUrl = process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_BASE_URL;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setQueryEnvAdditional({});
    if (originalOauth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalOauth;
    if (originalBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = originalBaseUrl;
  });

  it('points the SDK at the llmux proxy with a throwaway API key', () => {
    const { env } = buildQueryEnv();
    expect(env.ANTHROPIC_BASE_URL).toBe('http://localhost:3456');
    expect(env.ANTHROPIC_API_KEY).toBe('llmux-local');
  });

  it('deletes CLAUDE_CODE_OAUTH_TOKEN so the proxy is not bypassed', () => {
    const { env } = buildQueryEnv();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('removes competing provider selectors after both environment layers', () => {
    const keys = [
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_GATEWAY',
    ];
    for (const key of keys) vi.stubEnv(key, '1');
    setQueryEnvAdditional(Object.fromEntries(keys.map((key) => [key, 'overlay'])));
    const { env } = buildQueryEnv();
    for (const key of keys) {
      expect(Object.keys(env).includes(key)).toBe(false);
      expect(env[key]).toBeUndefined();
      expect(process.env[key]).toBe('1');
    }
  });

  it("passes no provider credential: llmux owns routing, so a host's Bedrock or Vertex settings stay in the bot", () => {
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '1');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-fixture');
    vi.stubEnv('AWS_ROLE_ARN', 'arn:aws:iam::1:role/r');
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/etc/gcp.json');
    const { env } = buildQueryEnv();
    for (const key of ['AWS_SECRET_ACCESS_KEY', 'AWS_ROLE_ARN', 'GOOGLE_APPLICATION_CREDENTIALS']) {
      expect(Object.keys(env), key).not.toContain(key);
    }
  });

  it('filters only auth headers, case insensitively, preserving custom routing metadata', () => {
    setQueryEnvAdditional({
      ANTHROPIC_CUSTOM_HEADERS:
        'Authorization: Bearer foreign\n X-API-Key : other-tenant\r\nX-Trace: retained\nx-llmux-claude-launch-model: sol',
    });
    const { env } = buildQueryEnv();
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe('X-Trace: retained\nx-llmux-claude-launch-model: sol');
  });

  it('omits an authentication-only custom header map without mutating the parent', () => {
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'Authorization: Bearer foreign\nX-Api-Key: other-tenant');
    const { env } = buildQueryEnv();
    expect(Object.keys(env).includes('ANTHROPIC_CUSTOM_HEADERS')).toBe(false);
    expect(process.env.ANTHROPIC_CUSTOM_HEADERS).toContain('foreign');
  });

  it('uses the per-user llmux tenant lease when one was issued', () => {
    const tenant = { secret: 'lmk-abc', baseUrl: 'http://localhost:3456' };
    const { env } = buildQueryEnv({ llmuxTenant: tenant });
    expect(env.ANTHROPIC_API_KEY).toBe('lmk-abc');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://localhost:3456');
  });

  it('falls back to the shared key (legacy tenant) when issuance produced nothing', () => {
    expect(buildQueryEnv({ llmuxTenant: null }).env.ANTHROPIC_API_KEY).toBe('llmux-local');
    expect(buildQueryEnv({}).env.ANTHROPIC_API_KEY).toBe('llmux-local');
  });

  it('does NOT mutate process.env', () => {
    buildQueryEnv();
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('INHERITED-OAUTH-TOKEN');
    expect(process.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  // The production composition: `ensureTenantKey` resolves against daemon A
  // while an operator flips the live setting to daemon B. The env built from
  // that lease must describe A ENTIRELY — pairing A's key with B's URL would
  // 401 on B instead of degrading to the shared key.
  describe('daemon flip between issuance and env build', () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'query-env-llmux-'));
      resetAuthRuntimeForTests(path.join(dir, 'auth-runtime.json'));
    });

    afterEach(() => {
      resetAuthRuntimeForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps the tenant lease coherent: both URL and key come from daemon A', () => {
      const tenantFromA = { secret: 'lmk-issued-by-A', baseUrl: 'http://localhost:3456' };
      setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456', apiKey: 'shared-key-B' });

      const { env } = buildQueryEnv({ llmuxTenant: tenantFromA });
      expect(env.ANTHROPIC_BASE_URL).toBe('http://localhost:3456');
      expect(env.ANTHROPIC_API_KEY).toBe('lmk-issued-by-A');
    });

    it('a dispatch without a lease uses the NEW daemon and its shared key', () => {
      setLlmuxSettings({ baseUrl: 'http://10.0.0.5:3456', apiKey: 'shared-key-B' });

      const { env } = buildQueryEnv();
      expect(env.ANTHROPIC_BASE_URL).toBe('http://10.0.0.5:3456');
      expect(env.ANTHROPIC_API_KEY).toBe('shared-key-B');
    });
  });
});
