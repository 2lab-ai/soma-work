/**
 * McpConfigBuilder — cron context tests.
 * SDK cron-tool blocking (Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 1)
 * is pinned in mcp-config-builder.test.ts (`McpConfigBuilder disallowedTools`).
 */
import { describe, expect, it, vi } from 'vitest';
import { internalServerSettings } from '../internal-mcp-servers';

function createMockMcpManager() {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as any;
}

// --- SOMA_CRON_CONTEXT isAdmin injection — cron manage UI admin scoping ---
describe('McpConfigBuilder — cron context isAdmin', () => {
  it('injects isAdmin=true for ADMIN_USERS member, false otherwise', async () => {
    const { McpConfigBuilder } = await import('../mcp-config-builder');
    const { resetAdminUsersCache } = await import('../admin-utils');
    const prev = process.env.ADMIN_USERS;
    try {
      process.env.ADMIN_USERS = 'U_ADMIN1,U_ADMIN2';
      resetAdminUsersCache();

      const builder = new McpConfigBuilder(createMockMcpManager());
      const adminConfig = await builder.buildConfig({ channel: 'C123', threadTs: 't1', user: 'U_ADMIN1' });
      const adminCtx = JSON.parse(internalServerSettings(adminConfig.mcpServers?.cron)?.SOMA_CRON_CONTEXT ?? 'null');
      expect(adminCtx.isAdmin).toBe(true);
      expect(adminCtx.user).toBe('U_ADMIN1');

      const userConfig = await builder.buildConfig({ channel: 'C123', threadTs: 't1', user: 'U_PLAIN' });
      const userCtx = JSON.parse(internalServerSettings(userConfig.mcpServers?.cron)?.SOMA_CRON_CONTEXT ?? 'null');
      expect(userCtx.isAdmin).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.ADMIN_USERS;
      else process.env.ADMIN_USERS = prev;
      resetAdminUsersCache();
    }
  });

  it('names the project a job made in this turn works for, and only when there is one', async () => {
    const { McpConfigBuilder } = await import('../mcp-config-builder');
    const builder = new McpConfigBuilder(createMockMcpManager());
    const contextOf = async (over: object) => {
      const { mcpServers } = await builder.buildConfig({ channel: 'C123', threadTs: 't1', user: 'U_PLAIN', ...over });
      return JSON.parse(internalServerSettings(mcpServers?.cron)?.SOMA_CRON_CONTEXT ?? 'null');
    };
    expect(await contextOf({ cronProjectId: 'p-1' })).toMatchObject({ user: 'U_PLAIN', projectId: 'p-1' });
    expect(await contextOf({})).not.toHaveProperty('projectId');
    // Someone let into the one task: the project's work, and no say over its jobs.
    expect(await contextOf({ projectTask: true })).toMatchObject({ projectTask: true });
    expect(await contextOf({ projectTask: true })).not.toHaveProperty('projectId');
  });
});
