import { getGitHubAppAuth, isGitHubAppConfigured } from '../github-auth.js';
import { Logger } from '../logger';
import type { McpServerConfig, McpStdioServerConfig } from './config-loader';

/**
 * Prepares the MCP servers the operator configured (`config.json#mcpServers`). Nothing is added to them: a server
 * started through `npx -y` costs every session two Node processes and an npx resolve at each CLI start. What a session
 * needs without configuration it has already — the native file tools, and the dev-tools `gh` for GitHub.
 */
export class McpServerFactory {
  private logger = new Logger('McpServerFactory');

  /**
   * Inject GitHub App authentication into server configurations
   */
  async injectGitHubAuth(servers: Record<string, McpServerConfig>): Promise<Record<string, McpServerConfig>> {
    const processedServers: Record<string, McpServerConfig> = {};

    for (const [serverName, serverConfig] of Object.entries(servers)) {
      if (serverName === 'github' && isGitHubAppConfigured()) {
        const githubAuth = getGitHubAppAuth();
        if (githubAuth) {
          try {
            const token = await githubAuth.getInstallationToken();
            const updatedConfig = { ...serverConfig };

            if (updatedConfig.type === 'stdio' || !updatedConfig.type) {
              const stdioConfig = updatedConfig as McpStdioServerConfig;
              stdioConfig.env = {
                ...stdioConfig.env,
                GITHUB_PERSONAL_ACCESS_TOKEN: token,
              };
            }

            processedServers[serverName] = updatedConfig;
            this.logger.debug('Updated GitHub MCP server to use GitHub App authentication');
            continue;
          } catch (error) {
            this.logger.error('Failed to get GitHub App token for MCP server:', error);
          }
        }
      }
      processedServers[serverName] = serverConfig;
    }

    return processedServers;
  }

  /**
   * The allowed-tools entry of each server
   */
  getDefaultAllowedTools(serverNames: string[]): string[] {
    return serverNames.map((serverName) => `mcp__${serverName}`);
  }
}
