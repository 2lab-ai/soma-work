/**
 * Review round 2 of #1648 (X2) — a node turn's git token comes only from this main host's own installation of the
 * GitHub App (`GITHUB_INSTALLATION_ID`). The App may be installed on other accounts too; a channel's repository under
 * one of those would otherwise get a node card write access the main host's own token never had. Such a repository —
 * or any, when no installation is configured — is refused before GitHub is asked for a token, and the refusal reaches
 * git as the credential ledger's other refusals do (`GitCredentialRefusedError`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config';
import { GitHubApiClient } from '../github/api-client';
import { ForeignInstallationError, GitHubAppAuth } from '../github-auth';
import {
  GIT_TOKEN_PERMISSIONS,
  GitCredentialRefusedError,
  githubAppTokenAuthority,
} from '../remote-node/git-credentials';

/** Two installations of the App: the host's (`111`, owner `ours`) and another account's (`222`, owner `theirs`). */
const INSTALLATIONS: Record<string, number> = { ours: 111, theirs: 222 };

let calls: string[];

beforeEach(() => {
  calls = [];
  vi.spyOn(GitHubApiClient.prototype, 'getAppJWT').mockReturnValue('app-jwt');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const at = String(url);
      calls.push(at);
      const repo = /\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(at);
      if (repo) {
        const id = INSTALLATIONS[repo[1]];
        return id
          ? new Response(JSON.stringify({ id }), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 404 });
      }
      if (at.endsWith('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: 'ghs_minted',
            expires_at: '2026-12-08T03:00:00Z',
            permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
            repository_selection: 'selected',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tokenCalls = () => calls.filter((c) => c.endsWith('/access_tokens'));

describe('GitHubAppAuth.mintRepositoryToken — only from the host’s configured installation', () => {
  const auth = (installationId?: string) => new GitHubAppAuth({ appId: '1', privateKey: 'unused', installationId });

  it('a repository of the host’s installation: minted from that installation', async () => {
    const minted = await auth('111').mintRepositoryToken('ours', 'repo', GIT_TOKEN_PERMISSIONS);
    expect(minted.token).toBe('ghs_minted');
    expect(tokenCalls()).toEqual(['https://api.github.com/app/installations/111/access_tokens']);
  });

  it('a repository of another installation of the App: refused, and GitHub is asked for no token', async () => {
    await expect(auth('111').mintRepositoryToken('theirs', 'repo', GIT_TOKEN_PERMISSIONS)).rejects.toThrow(
      ForeignInstallationError,
    );
    await expect(auth('111').mintRepositoryToken('theirs', 'repo', GIT_TOKEN_PERMISSIONS)).rejects.toThrow(
      /theirs\/repo is not in this main host’s GitHub App installation/,
    );
    expect(tokenCalls()).toEqual([]);
  });

  it('no configured installation (the host’s own token has none): every repository is refused, GitHub is not asked', async () => {
    for (const installationId of [undefined, '', 'not-a-number']) {
      await expect(auth(installationId).mintRepositoryToken('ours', 'repo', GIT_TOKEN_PERMISSIONS)).rejects.toThrow(
        ForeignInstallationError,
      );
    }
    expect(calls).toEqual([]);
  });
});

describe('githubAppTokenAuthority — the refusal is the credential ledger’s', () => {
  it('another installation’s repository: `GitCredentialRefusedError` (named to git like the other refusals)', async () => {
    Object.assign(config.github, { appId: '1', privateKey: 'unused', installationId: '111' });
    const authority = githubAppTokenAuthority();
    const refused = await authority.mint({ owner: 'theirs', name: 'repo' }, GIT_TOKEN_PERMISSIONS).catch((e) => e);
    expect(refused).toBeInstanceOf(GitCredentialRefusedError);
    expect((refused as Error).message).toMatch(/theirs\/repo is not in this main host’s GitHub App installation/);
    expect(tokenCalls()).toEqual([]);
    const minted = await authority.mint({ owner: 'ours', name: 'repo' }, GIT_TOKEN_PERMISSIONS);
    expect(minted.token).toBe('ghs_minted');
    expect(tokenCalls()).toEqual(['https://api.github.com/app/installations/111/access_tokens']);
  });
});
