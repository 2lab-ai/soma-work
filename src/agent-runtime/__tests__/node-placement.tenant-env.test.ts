/**
 * Review round 2 of #1549 (P1 ⑤): a node card's query env must name exactly its owner's llmux (URL, key) pair and no
 * other LLM credential — the LLM proxy fixes the turn's upstream from it. Anything else is refused before any spawn.
 */
import { describe, expect, it } from 'vitest';
import { assertNodeTurnTenantEnv, NodeTurnUnavailableError } from '../node-placement';

const OWNER = { baseUrl: 'http://127.0.0.1:3456', secret: 'lmk-owner-tenant-secret' };
const EXACT = { PATH: '/usr/bin', ANTHROPIC_BASE_URL: OWNER.baseUrl, ANTHROPIC_API_KEY: OWNER.secret };

describe('assertNodeTurnTenantEnv', () => {
  it('the owner’s exact pair passes', () => {
    expect(() => assertNodeTurnTenantEnv(EXACT, OWNER)).not.toThrow();
  });

  it.each([
    ['no owner key at all', EXACT, null],
    [
      'the CCP path (the lease’s OAuth token, no owner pair)',
      { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'lease' },
      OWNER,
    ],
    ['another daemon’s URL', { ...EXACT, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' }, OWNER],
    ['the shared key on the owner’s URL', { ...EXACT, ANTHROPIC_API_KEY: 'shared-llmux-key' }, OWNER],
    ['the pair and an OAuth token beside it', { ...EXACT, CLAUDE_CODE_OAUTH_TOKEN: 'lease' }, OWNER],
    ['the pair and an auth token beside it', { ...EXACT, ANTHROPIC_AUTH_TOKEN: 'other' }, OWNER],
  ])('%s: refused', (_label, env, tenant) => {
    expect(() => assertNodeTurnTenantEnv(env as Record<string, string>, tenant)).toThrow(NodeTurnUnavailableError);
  });
});
