import { describe, expect, it } from 'vitest';
import { dropForbiddenEnv, FORBIDDEN_WIRE_ENV_KEYS, isForbiddenWireEnvKey } from '../wire-env';

describe('forbidden wire env (the node’s own check)', () => {
  it('names every credential and main-side path the plan forbids', () => {
    expect([...FORBIDDEN_WIRE_ENV_KEYS].sort()).toEqual(
      expect.arrayContaining([
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CONFIG_DIR',
        'DATA_DIR',
        'GH_CONFIG_DIR',
        'GH_TOKEN',
        'GITHUB_TOKEN',
        'HOME',
        'SOMA_CONFIG_DIR',
      ]),
    );
  });

  it.each([
    'SOMA_',
    'SOMA_ANY',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_MODEL',
    'PATH',
    'SOMAWORK_HOME',
    'GITHUB_PERSONAL_ACCESS_TOKEN',
    'NPM_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'DB_PASSWORD',
    'OPENAI_API_KEY',
  ])('forbids %s', (key) => {
    expect(isForbiddenWireEnvKey(key)).toBe(true);
  });

  it.each([
    'DISABLE_AUTO_COMPACT',
    'CLAUDE_CODE_STREAM_CLOSE_TIMEOUT',
    'MAX_THINKING_TOKENS',
    'CLAUDE_CODE_ENTRYPOINT',
  ])('lets %s through', (key) => {
    expect(isForbiddenWireEnvKey(key)).toBe(false);
  });

  it('forbids a name whatever its letter case', () => {
    expect(isForbiddenWireEnvKey('home')).toBe(true);
    expect(isForbiddenWireEnvKey('Soma_Config_Dir')).toBe(true);
  });

  it('drops forbidden keys and unset values, keeps the rest', () => {
    expect(
      dropForbiddenEnv({ HOME: '/main', SOMA_X: '1', GH_TOKEN: 't', DISABLE_AUTO_COMPACT: '1', EMPTY: undefined }),
    ).toEqual({ DISABLE_AUTO_COMPACT: '1' });
  });
});
