/**
 * A node turn's git token from GitHub (#1531; review round 1 of #1549, grok P2): `createRepositoryToken` keeps a token
 * only when GitHub's answer shows it is what was asked for — narrowed to the selected repository, with the permissions
 * it names and no more. An answer that does not say (no `permissions`) or that is not narrowed
 * (`repository_selection` other than `selected`) is not trusted: the token is revoked at once and the call fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubApiClient } from '../api-client';

const ASKED = { contents: 'write', pull_requests: 'write' } as const;

let calls: Array<{ url: string; method: string; authorization?: string }>;

function stubGitHub(tokenAnswer: Record<string, unknown>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        authorization: headers.get('authorization') ?? '',
      });
      if (String(url).endsWith('/access_tokens')) {
        return new Response(JSON.stringify(tokenAnswer), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (String(url) === 'https://api.github.com/installation/token') return new Response(null, { status: 204 });
      return new Response('{}', { status: 404 });
    }),
  );
}

function client(): GitHubApiClient {
  const c = new GitHubApiClient({ appId: '1', privateKey: 'unused' });
  vi.spyOn(c, 'getAppJWT').mockReturnValue('app-jwt');
  return c;
}

const revokes = () => calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/installation/token'));

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GitHubApiClient.createRepositoryToken', () => {
  it('keeps a token narrowed to the selected repository with exactly what was asked (and read-only metadata)', async () => {
    stubGitHub({
      token: 'ghs_good_token',
      expires_at: '2026-12-01T03:00:00Z',
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      repository_selection: 'selected',
    });
    const info = await client().createRepositoryToken(42, 'repo', ASKED);
    expect(info.token).toBe('ghs_good_token');
    expect(revokes()).toEqual([]);
  });

  it.each([
    ['no permissions in the answer', { repository_selection: 'selected' }],
    [
      'the token is not narrowed to the selected repositories',
      { permissions: { contents: 'write', pull_requests: 'write' }, repository_selection: 'all' },
    ],
    ['no repository selection in the answer', { permissions: { contents: 'write', pull_requests: 'write' } }],
    [
      'more than was asked',
      {
        permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
        repository_selection: 'selected',
      },
    ],
  ])('%s: the token is revoked at once and the call fails', async (_label, answer) => {
    stubGitHub({ token: 'ghs_untrusted_token', expires_at: '2026-12-01T03:00:00Z', ...answer });
    await expect(client().createRepositoryToken(42, 'repo', ASKED)).rejects.toThrow(/GitHub/);
    expect(revokes()).toEqual([
      {
        url: 'https://api.github.com/installation/token',
        method: 'DELETE',
        authorization: 'Bearer ghs_untrusted_token',
      },
    ]);
  });
});
