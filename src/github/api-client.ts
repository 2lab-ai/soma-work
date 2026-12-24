import jwt from 'jsonwebtoken';
import { Logger } from '../logger';

const logger = new Logger('GitHubApiClient');

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  installationId?: string;
}

export interface TokenInfo {
  token: string;
  expiresAt: Date;
}

export interface Installation {
  id: number;
  account: {
    login: string;
    type: string;
  };
}

/**
 * GitHub API client for App authentication
 * Handles JWT generation and API calls
 */
export class GitHubApiClient {
  private appId: string;
  private privateKey: string;

  constructor(config: GitHubAppConfig) {
    this.appId = config.appId;
    this.privateKey = config.privateKey;
  }

  /**
   * Generate JWT for GitHub App authentication
   */
  getAppJWT(): string {
    try {
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        // Both ends leave a minute for a clock that is off: GitHub refuses an `iat` in its future, and an `exp` more
        // than 10 minutes ahead of its own clock.
        iat: now - 60,
        exp: now + 9 * 60,
        iss: this.appId,
      };

      return jwt.sign(payload, this.privateKey, { algorithm: 'RS256' });
    } catch (error) {
      logger.error('Failed to generate GitHub App JWT:', error);
      throw new Error(`Failed to generate GitHub App JWT: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Get installation access token from GitHub API
   */
  async getInstallationToken(installationId: number): Promise<TokenInfo> {
    try {
      logger.debug(`Generating GitHub App installation token for installation ${installationId}`);

      const appJWT = this.getAppJWT();
      const response = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appJWT}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'Claude-Code-Slack-Bot/1.0.0',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        // `statusText` is empty over HTTP/2; GitHub's reason is in the body.
        const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
        const reason = typeof body?.message === 'string' ? body.message : response.statusText;
        throw new Error(`GitHub API error: ${response.status} ${reason}`.trimEnd());
      }

      const tokenData = (await response.json()) as { token: string; expires_at: string };
      const expiresAt = new Date(tokenData.expires_at);

      logger.debug(`GitHub App installation token generated, expires at ${expiresAt.toISOString()}`);

      return {
        token: tokenData.token,
        expiresAt,
      };
    } catch (error) {
      logger.error('Failed to generate GitHub App installation token:', error);
      throw new Error(
        `Failed to authenticate with GitHub App: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /** The installation of this App on `owner/repo` (`GET /repos/{owner}/{repo}/installation`). */
  async getRepositoryInstallationId(owner: string, repo: string): Promise<number> {
    const response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
      {
        headers: {
          Authorization: `Bearer ${this.getAppJWT()}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Claude-Code-Slack-Bot/1.0.0',
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    const body = (await response.json()) as { id?: unknown };
    if (typeof body.id !== 'number') throw new Error('GitHub API error: no installation id');
    return body.id;
  }

  /**
   * An installation token narrowed to one repository and to `permissions` (#1531 — a node turn's git token). The token
   * is kept only when GitHub's answer shows it is that: `repository_selection` is `selected`, and `permissions` names
   * nothing beyond the ones asked for (and read-only `metadata`, which every token has). An answer that does not say —
   * no `permissions`, no or another selection — is not trusted either: the token is revoked and this throws.
   */
  async createRepositoryToken(
    installationId: number,
    repository: string,
    permissions: Readonly<Record<string, 'read' | 'write'>>,
  ): Promise<TokenInfo> {
    const response = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.getAppJWT()}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Claude-Code-Slack-Bot/1.0.0',
      },
      body: JSON.stringify({ repositories: [repository], permissions }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    const data = (await response.json()) as {
      token: string;
      expires_at: string;
      permissions?: Record<string, string>;
      repository_selection?: string;
    };
    const refuse = async (why: string): Promise<never> => {
      await this.revokeInstallationToken(data.token).catch(() => undefined);
      throw new Error(`GitHub token refused: ${why}`);
    };
    if (!data.permissions || typeof data.permissions !== 'object') {
      return refuse('GitHub did not say which permissions it granted');
    }
    if (data.repository_selection !== 'selected') {
      return refuse('GitHub did not narrow it to the selected repository');
    }
    const extra = Object.entries(data.permissions).filter(
      ([name, level]) => !(name === 'metadata' && level === 'read') && permissions[name] !== level,
    );
    if (extra.length > 0) {
      return refuse(`GitHub granted more than was asked: ${extra.map(([name]) => name).join(', ')}`);
    }
    return { token: data.token, expiresAt: new Date(data.expires_at) };
  }

  /** Revoke an installation token now (`DELETE /installation/token`, authenticated by the token itself). */
  revokeInstallationToken(token: string): Promise<void> {
    return revokeInstallationToken(token);
  }

  /**
   * List all installations for the GitHub App
   */
  async listInstallations(): Promise<Installation[]> {
    try {
      logger.debug('Fetching GitHub App installations');

      const appJWT = this.getAppJWT();
      const response = await fetch('https://api.github.com/app/installations', {
        headers: {
          Authorization: `Bearer ${appJWT}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'Claude-Code-Slack-Bot/1.0.0',
        },
      });

      if (!response.ok) {
        throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
      }

      const installations = (await response.json()) as Array<{
        id: number;
        account: { login: string; type: string };
      }>;
      logger.debug(`Found ${installations.length} GitHub App installations`);

      return installations.map((installation) => ({
        id: installation.id,
        account: {
          login: installation.account.login,
          type: installation.account.type,
        },
      }));
    } catch (error) {
      logger.error('Failed to list GitHub App installations:', error);
      throw new Error(`Failed to list installations: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}

/**
 * Revoke an installation token now (`DELETE /installation/token`). Authenticated by the token itself — no App ID, no
 * private key: a token can be revoked after the App's configuration is gone (#1531, review round 2 of #1549).
 */
export async function revokeInstallationToken(token: string): Promise<void> {
  const response = await fetch('https://api.github.com/installation/token', {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Claude-Code-Slack-Bot/1.0.0',
    },
    signal: AbortSignal.timeout(15_000),
  });
  // 401: already revoked or expired — the token is dead either way.
  if (!response.ok && response.status !== 401) {
    throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
  }
}
