/**
 * The env that may cross to a node (#1526, plan v3 §C): an allowlist of non-secret session settings. Everything else
 * of the main side's env — its credentials, its paths, every SOMA_* setting — stays home.
 */
import { FORBIDDEN_WIRE_ENV_KEYS, isForbiddenWireEnvKey } from '@soma/remote-node/wire-env';
import { describe, expect, it } from 'vitest';
import { STREAM_TURN_ENV } from '../../claude-code/build-stream-options';
import { WIRE_ENV_ALLOWLIST, wireEnv } from '../wire-env';

describe('wireEnv', () => {
  it('keeps the non-secret session settings the main side sets for the CLI', () => {
    expect(
      wireEnv({
        DISABLE_AUTO_COMPACT: '1',
        CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '977000',
        CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '310000',
        MAX_THINKING_TOKENS: '1024',
        CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        CLAUDE_AGENT_SDK_VERSION: '0.3.321',
      }),
    ).toEqual({
      DISABLE_AUTO_COMPACT: '1',
      CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE: '977000',
      CLAUDE_CODE_STREAM_CLOSE_TIMEOUT: '310000',
      MAX_THINKING_TOKENS: '1024',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
      CLAUDE_AGENT_SDK_VERSION: '0.3.321',
    });
  });

  it('takes what every turn sets for its CLI to the node whole', () => {
    expect(wireEnv(STREAM_TURN_ENV)).toEqual(STREAM_TURN_ENV);
  });

  it.each([
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GH_CONFIG_DIR',
    'HOME',
    'DATA_DIR',
    'SOMA_CONFIG_DIR',
    'CLAUDE_CONFIG_DIR',
    'SOMA_SECRETS_DIR',
    'SOMA_ANYTHING_AT_ALL',
  ])('never puts %s on the wire', (key) => {
    expect(isForbiddenWireEnvKey(key)).toBe(true);
    expect(wireEnv({ [key]: 'value', DISABLE_AUTO_COMPACT: '1' })).toEqual({ DISABLE_AUTO_COMPACT: '1' });
  });

  it('drops everything not on the allowlist (the main side’s PATH, locale, proxies, CLI temp dir …)', () => {
    expect(
      wireEnv({
        PATH: '/usr/bin',
        LANG: 'C',
        HTTPS_PROXY: 'http://user:pass@proxy',
        CLAUDE_CODE_TMPDIR: '/tmp/.soma-ct/U1',
        HOOKS_PROXY_ENABLED: 'true',
        SOME_RANDOM_KEY: 'x',
        UNSET: undefined,
      }),
    ).toEqual({});
  });

  it('holds no forbidden key on its allowlist (both lists together can never let one through)', () => {
    for (const key of WIRE_ENV_ALLOWLIST) expect(isForbiddenWireEnvKey(key), key).toBe(false);
    for (const key of FORBIDDEN_WIRE_ENV_KEYS) expect(WIRE_ENV_ALLOWLIST.has(key), key).toBe(false);
  });
});
