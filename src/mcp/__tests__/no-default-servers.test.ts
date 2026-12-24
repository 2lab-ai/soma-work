import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getInstallationToken, app } = vi.hoisted(() => ({
  getInstallationToken: vi.fn(async () => 'ghs_installation'),
  app: { configured: false },
}));
vi.mock('../../github-auth.js', () => ({
  isGitHubAppConfigured: () => app.configured,
  getGitHubAppAuth: () => (app.configured ? { getInstallationToken } : undefined),
}));

import { McpManager } from '../../mcp-manager';

/**
 * A session gets the external MCP servers the operator configured in `config.json#mcpServers`, and no other: each
 * server started through `npx -y` costs two Node processes per session and an npx resolve at every CLI start.
 */
const GITHUB = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { LOG_LEVEL: 'warn' } };
const FILESYSTEM = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/srv/data'] };

/** Every GitHub identity a host may have. */
const IDENTITIES = [
  { label: 'no GitHub identity', configured: false, token: undefined },
  { label: 'a GITHUB_TOKEN', configured: false, token: 'ghp_host' },
  { label: 'a GitHub App', configured: true, token: undefined },
  { label: 'a GitHub App and its GITHUB_TOKEN', configured: true, token: 'ghs_refreshed' },
];

describe('external MCP servers: only the configured ones', () => {
  const saved = process.env.GITHUB_TOKEN;

  beforeEach(() => {
    getInstallationToken.mockClear();
    getInstallationToken.mockImplementation(async () => 'ghs_installation');
  });
  afterEach(() => {
    app.configured = false;
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  });

  const host = ({ configured, token }: (typeof IDENTITIES)[number]) => {
    app.configured = configured;
    if (token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = token;
  };

  for (const identity of IDENTITIES) {
    describe(`with ${identity.label}`, () => {
      beforeEach(() => host(identity));

      it('no configuration: no server, no allowed tool, no token fetched', async () => {
        const manager = McpManager.fromParsedServers({});
        expect(await manager.getServerConfiguration()).toBeUndefined();
        expect(manager.getDefaultAllowedTools()).toEqual([]);
        expect(getInstallationToken).not.toHaveBeenCalled();
      });

      it('another server configured: that one alone, and its tools alone', async () => {
        const manager = McpManager.fromParsedServers({ jira: { type: 'http', url: 'https://jira.example.com/mcp' } });
        expect(await manager.getServerConfiguration()).toEqual({
          jira: { type: 'http', url: 'https://jira.example.com/mcp' },
        });
        expect(manager.getDefaultAllowedTools()).toEqual(['mcp__jira']);
      });

      it('github and filesystem configured: both kept as configured, both allowed', async () => {
        const manager = McpManager.fromParsedServers({ github: GITHUB, filesystem: FILESYSTEM });
        const servers = await manager.getServerConfiguration();
        expect(Object.keys(servers ?? {})).toEqual(['github', 'filesystem']);
        expect(servers?.filesystem).toEqual(FILESYSTEM);
        expect(servers?.github).toEqual(
          identity.configured
            ? { ...GITHUB, env: { ...GITHUB.env, GITHUB_PERSONAL_ACCESS_TOKEN: 'ghs_installation' } }
            : GITHUB,
        );
        expect(manager.getDefaultAllowedTools()).toEqual(['mcp__github', 'mcp__filesystem']);
        // The token goes into this turn's copy, never into the operator's config.
        expect(GITHUB.env).toEqual({ LOG_LEVEL: 'warn' });
      });
    });
  }

  it('a failed App token leaves the configured github server as it is', async () => {
    host(IDENTITIES[2]);
    getInstallationToken.mockRejectedValueOnce(new Error('GitHub is down'));
    const manager = McpManager.fromParsedServers({ github: GITHUB });
    expect(await manager.getServerConfiguration()).toEqual({ github: GITHUB });
  });

  it('the shown list says that no server is configured', async () => {
    expect(await McpManager.fromParsedServers({}).formatMcpInfo()).toBe('No MCP servers configured.');
  });
});
