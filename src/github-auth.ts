import path from 'path';
import { config } from './config.js';
import { DATA_DIR } from './env-paths.js';
import {
  GhHostsWriteError,
  GitCredentialsManager,
  GitHubApiClient,
  type GitHubAppConfig,
  type Installation,
  TokenRefreshScheduler,
} from './github/index.js';
import { Logger } from './logger.js';

const logger = new Logger('GitHubAuth');

// Re-export types for backward compatibility
export type { GitHubAppConfig };

/**
 * Review round 2 of #1648 (X2) — a per-repository token is asked for a repository outside this main host's configured
 * installation of the App (`GITHUB_INSTALLATION_ID`), or the host has none configured. The App may be installed on
 * other accounts too; the main host's own token reaches none of their repositories, so a node card's token may not
 * either.
 */
export class ForeignInstallationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForeignInstallationError';
  }
}

/**
 * GitHubAppAuth - Facade that coordinates GitHub authentication components
 * Maintains backward compatibility while delegating to specialized classes
 */
export class GitHubAppAuth {
  private apiClient: GitHubApiClient;
  private credentialsManager: GitCredentialsManager;
  private tokenScheduler: TokenRefreshScheduler | null = null;
  private installationId?: number;

  constructor(private appConfig: GitHubAppConfig) {
    this.apiClient = new GitHubApiClient(appConfig);
    // Agent shells' gh reads the App token from here (#834): rewritten on every refresh, so it never goes stale.
    this.credentialsManager = new GitCredentialsManager(path.join(DATA_DIR, 'gh'));

    if (appConfig.installationId) {
      this.installationId = parseInt(appConfig.installationId, 10);
      this.tokenScheduler = new TokenRefreshScheduler(this.apiClient, this.credentialsManager, this.installationId);
    }
  }

  /**
   * Get installation token (delegates to TokenRefreshScheduler or ApiClient)
   */
  async getInstallationToken(installationId?: number): Promise<string> {
    const targetInstallationId = installationId || this.installationId;

    if (!targetInstallationId) {
      throw new Error(
        'Installation ID is required. Either provide it as parameter or configure it in environment variables.',
      );
    }

    // If we have a scheduler for this installation, use it (handles caching)
    if (this.tokenScheduler && targetInstallationId === this.installationId) {
      return this.tokenScheduler.getToken();
    }

    // Otherwise, get token directly from API
    const tokenInfo = await this.apiClient.getInstallationToken(targetInstallationId);
    try {
      await this.credentialsManager.updateCredentials(tokenInfo.token);
    } catch (error) {
      // git's credentials are written; only the agents' gh hosts.yml is not (no scheduler retries a one-off token).
      if (!(error instanceof GhHostsWriteError)) throw error;
      logger.warn(error.message);
    }
    return tokenInfo.token;
  }

  /**
   * A token for one repository with `permissions` only, from the installation on that repository (#1531 — a node
   * turn's git token). Not cached, not written to the bot's git or gh config: it is the node turn's, and it is revoked
   * when the turn ends. Only from this main host's configured installation (review round 2 of #1648, X2): a repository
   * of another installation of the App, or any when none is configured, is {@link ForeignInstallationError} before
   * GitHub is asked for a token.
   */
  async mintRepositoryToken(
    owner: string,
    name: string,
    permissions: Readonly<Record<string, 'read' | 'write'>>,
  ): Promise<{ token: string; expiresAt: number }> {
    const own = this.installationId;
    if (own === undefined || !Number.isSafeInteger(own)) {
      throw new ForeignInstallationError(
        'this main host has no configured GitHub App installation, so it serves no repository token',
      );
    }
    const installationId = await this.apiClient.getRepositoryInstallationId(owner, name);
    if (installationId !== own) {
      throw new ForeignInstallationError(
        `${owner}/${name} is not in this main host’s GitHub App installation: only a repository the main host’s own ` +
          'installation covers is served',
      );
    }
    const info = await this.apiClient.createRepositoryToken(own, name, permissions);
    return { token: info.token, expiresAt: info.expiresAt.getTime() };
  }

  /** Revoke an installation token now (`DELETE /installation/token`). */
  revokeInstallationToken(token: string): Promise<void> {
    return this.apiClient.revokeInstallationToken(token);
  }

  /**
   * List all installations for the GitHub App
   */
  async listInstallations(): Promise<Installation[]> {
    return this.apiClient.listInstallations();
  }

  private appSlug?: string;

  /** The App's slug (`<slug>[bot]` is its login), from `GET /app` — cached. Undefined when GitHub cannot be read. */
  async getAppSlug(): Promise<string | undefined> {
    if (this.appSlug) return this.appSlug;
    try {
      const res = await fetch('https://api.github.com/app', {
        headers: { Authorization: `Bearer ${this.apiClient.getAppJWT()}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        logger.warn('GET /app was refused; the App slug is unknown', { status: res.status });
        return undefined;
      }
      const body = (await res.json()) as { slug?: unknown };
      if (typeof body.slug === 'string' && /^[\w-]+$/.test(body.slug)) this.appSlug = body.slug;
      return this.appSlug;
    } catch (error) {
      logger.warn('Failed to read the GitHub App slug', { error: (error as Error)?.message });
      return undefined;
    }
  }

  /**
   * Start automatic token refresh
   */
  async startAutoRefresh(): Promise<void> {
    if (!this.tokenScheduler) {
      logger.warn('Cannot start auto-refresh: no installation ID configured');
      return;
    }

    await this.tokenScheduler.startAutoRefresh();
  }

  /**
   * Stop automatic token refresh
   */
  stopAutoRefresh(): void {
    if (this.tokenScheduler) {
      this.tokenScheduler.stopAutoRefresh();
    }
  }
}

// Singleton instance
let githubAppAuth: GitHubAppAuth | null = null;

export function getGitHubAppAuth(): GitHubAppAuth | null {
  if (!config.github.appId || !config.github.privateKey) {
    return null;
  }

  if (!githubAppAuth) {
    githubAppAuth = new GitHubAppAuth({
      appId: config.github.appId,
      privateKey: config.github.privateKey,
      installationId: config.github.installationId,
    });
  }

  return githubAppAuth;
}

export function isGitHubAppConfigured(): boolean {
  return !!(config.github.appId && config.github.privateKey);
}

export async function discoverInstallations(): Promise<void> {
  const githubAuth = getGitHubAppAuth();
  if (!githubAuth) {
    logger.error('GitHub App not configured. Please set GITHUB_APP_ID and GITHUB_PRIVATE_KEY environment variables.');
    return;
  }

  try {
    const installations = await githubAuth.listInstallations();

    if (installations.length === 0) {
      logger.info(
        'No GitHub App installations found. Please install the app on at least one organization or repository.',
      );
      return;
    }

    logger.info('GitHub App installations found:');
    installations.forEach((installation, index) => {
      logger.info(
        `  ${index + 1}. ${installation.account.login} (${installation.account.type}) - ID: ${installation.id}`,
      );
    });

    if (!config.github.installationId) {
      logger.info('To use GitHub integration, set GITHUB_INSTALLATION_ID to one of the IDs above.');
    } else {
      const currentInstallation = installations.find((inst) => inst.id.toString() === config.github.installationId);
      if (currentInstallation) {
        logger.info(
          `Currently configured for: ${currentInstallation.account.login} (${currentInstallation.account.type})`,
        );
      } else {
        logger.warn(`Configured installation ID ${config.github.installationId} not found in available installations.`);
      }
    }
  } catch (error) {
    logger.error('Failed to discover GitHub App installations:', error);
  }
}
