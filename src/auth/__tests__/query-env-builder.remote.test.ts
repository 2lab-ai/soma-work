/**
 * The remote mode of the query env (#1531, .prd/42 §5, R7 · R10 — V4a.1 unit half): a turn placed on a node gets the
 * turn's env without the main side's credentials and paths — the same forbidden list the wire guard uses (RN-1) — and
 * the LLM upstream the main side's proxy will use instead is read from the credentials it took out: the base URL and
 * the auth of the turn's own tenant, fixed here, never from what the node sends.
 */
import { isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { inspectSpawnFrame } from '@soma/remote-node/wire-guard';
import { describe, expect, it } from 'vitest';
import { buildRemoteQueryEnv, llmUpstreamOf, upstreamSecretValues } from '../query-env-builder';

const MAIN_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/main/home',
  DATA_DIR: '/main/data',
  SOMA_CONFIG_DIR: '/main/config',
  CLAUDE_CONFIG_DIR: '/main/claude',
  CLAUDE_CODE_TMPDIR: '/main/tmp/claude',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-main',
  ANTHROPIC_API_KEY: 'tenant-key',
  ANTHROPIC_AUTH_TOKEN: 'auth-main',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787',
  GITHUB_TOKEN: 'ghs_main',
  GH_TOKEN: 'gh-main',
  GH_CONFIG_DIR: '/main/gh',
  HOOKS_PROXY_ENABLED: 'true',
  DISABLE_AUTO_COMPACT: '1',
  CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '977000',
  CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '310000',
  UNSET: undefined,
};

describe('buildRemoteQueryEnv', () => {
  it('drops every main credential and path the brief names, with the wire guard’s own list', () => {
    const { env } = buildRemoteQueryEnv(MAIN_ENV, isForbiddenWireEnvKey);
    for (const key of [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GH_CONFIG_DIR',
      'HOME',
      'DATA_DIR',
      'SOMA_CONFIG_DIR',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_TMPDIR',
      'ANTHROPIC_BASE_URL',
      'PATH',
    ]) {
      expect(env, key).not.toHaveProperty(key);
    }
    for (const value of ['oauth-main', 'tenant-key', 'auth-main', 'ghs_main', 'gh-main', '/main/']) {
      expect(JSON.stringify(env)).not.toContain(value);
    }
    expect(env).toMatchObject({
      DISABLE_AUTO_COMPACT: '1',
      CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '977000',
      CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '310000',
    });
    expect(env).not.toHaveProperty('UNSET');
  });

  it('a value that names a main path is dropped even under an allowed name', () => {
    const { env } = buildRemoteQueryEnv({ ...MAIN_ENV, MAX_THINKING_TOKENS: '/main/data/x' }, isForbiddenWireEnvKey);
    expect(env).not.toHaveProperty('MAX_THINKING_TOKENS');
  });

  it('hands the upstream to the main side’s proxy, not to the node', () => {
    const { upstream } = buildRemoteQueryEnv(MAIN_ENV, isForbiddenWireEnvKey);
    expect(upstream).toEqual({ baseUrl: 'http://127.0.0.1:8787', headers: { 'x-api-key': 'tenant-key' } });
  });
});

describe('llmUpstreamOf — the turn’s own tenant, read from the credentials taken out', () => {
  it('llmux: the tenant daemon and the tenant key', () => {
    expect(llmUpstreamOf({ ANTHROPIC_BASE_URL: 'http://llmux.example:9000/', ANTHROPIC_API_KEY: 'k' })).toEqual({
      baseUrl: 'http://llmux.example:9000',
      headers: { 'x-api-key': 'k' },
    });
  });

  it('a subscription lease: Anthropic’s API with the OAuth token and its beta', () => {
    expect(llmUpstreamOf({ CLAUDE_CODE_OAUTH_TOKEN: 'o' })).toEqual({
      baseUrl: 'https://api.anthropic.com',
      headers: { authorization: 'Bearer o' },
      betas: ['oauth-2025-04-20'],
    });
  });

  it('an auth token: bearer', () => {
    expect(llmUpstreamOf({ ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'https://gw.example' })).toEqual({
      baseUrl: 'https://gw.example',
      headers: { authorization: 'Bearer t' },
    });
  });

  it('the operator’s custom headers ride with the main side’s request', () => {
    expect(
      llmUpstreamOf({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant: acme\nx-api-key: nope\nbad line' }),
    ).toEqual({ baseUrl: 'https://api.anthropic.com', headers: { 'x-api-key': 'k', 'x-tenant': 'acme' } });
  });

  it('no credential: no upstream (the turn cannot be served)', () => {
    expect(() => llmUpstreamOf({ PATH: '/usr/bin' })).toThrow(/credential/);
  });
});

// llmux #349 — a persistent session names its effort in `x-llmux-effort`. On a node card the main-side proxy attaches
// the turn's upstream headers, so the header reaches llmux there too; its value is a level name, not a credential, so it
// is no wire-guard needle (a system prompt saying "persistent memory" must not refuse the spawn).
describe('the llmux effort header on a node card', () => {
  const env = {
    ANTHROPIC_API_KEY: 'tenant-key-123',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456',
    ANTHROPIC_CUSTOM_HEADERS: 'x-team-secret: operator-credential\nx-llmux-effort: persistent',
  };

  it('rides the upstream headers the main-side proxy attaches', () => {
    const { upstream } = buildRemoteQueryEnv(env, isForbiddenWireEnvKey);
    expect(upstream.headers['x-llmux-effort']).toBe('persistent');
    expect(upstream.headers['x-team-secret']).toBe('operator-credential');
  });

  it('is not a secret needle; every other upstream header still is', () => {
    const secrets = upstreamSecretValues(llmUpstreamOf(env));
    expect(secrets).not.toContain('persistent');
    expect(secrets).toContain('operator-credential');
    expect(secrets).toContain('tenant-key-123');
    // Only the public level is exempt: anything else under that name is still a needle.
    const odd = llmUpstreamOf({ ...env, ANTHROPIC_CUSTOM_HEADERS: 'x-llmux-effort: gw-token-abcdef123' });
    expect(upstreamSecretValues(odd)).toContain('gw-token-abcdef123');
  });

  it('a spawn whose system prompt says "persistent memory" passes the guard; the header value as a needle would refuse it', () => {
    const upstream = llmUpstreamOf(env);
    const frame = { cwd: 'card', args: ['--system-prompt', 'You have persistent memory across sessions.'], env: {} };
    expect(inspectSpawnFrame(frame, { secretValues: upstreamSecretValues(upstream) })).toEqual([]);
    expect(inspectSpawnFrame(frame, { secretValues: Object.values(upstream.headers) })).not.toEqual([]);
  });
});
