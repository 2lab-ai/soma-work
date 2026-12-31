import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock env-paths to use a non-existent config file, preventing test pollution
// from the host machine's actual config (which may contain server-tools section).
vi.mock('../env-paths', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../env-paths')>();
  return {
    ...orig,
    CONFIG_FILE: '/tmp/__nonexistent_test_config__.json',
  };
});

import type { SlackMcpServer } from '@soma/mcp-server-slack-mcp';
import { internalServerSettings } from '../internal-mcp-servers';
import { isMidThreadMention, type McpConfig, McpConfigBuilder } from '../mcp-config-builder';

process.env.SLACK_BOT_TOKEN = 'xoxb-builder-test';

describe('McpConfigBuilder disallowedTools', () => {
  function createMockMcpManager() {
    return {
      getServerConfiguration: vi.fn().mockResolvedValue({}),
      getDefaultAllowedTools: vi.fn().mockReturnValue([]),
    } as any;
  }

  it('McpConfig type includes disallowedTools field', () => {
    const config: McpConfig = {
      permissionMode: 'default',
      userBypass: false,
      somaPermissionMode: 'legacy',
      disallowedTools: ['AskUserQuestion'],
    };
    expect(config.disallowedTools).toEqual(['AskUserQuestion']);
  });

  it('populates disallowedTools with AskUserQuestion when slackContext is provided', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({ channel: 'C123', user: 'U123' });

    expect(config.disallowedTools).toEqual(['AskUserQuestion', 'CronCreate', 'CronDelete', 'CronList']);
  });

  it('adds EnterPlanMode and ExitPlanMode to allowedTools', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({ channel: 'C123', user: 'U123' });

    expect(config.allowedTools).toContain('EnterPlanMode');
    expect(config.allowedTools).toContain('ExitPlanMode');
  });

  it('does not set disallowedTools without slackContext', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig();

    expect(config.disallowedTools).toBeUndefined();
  });
});

describe('McpConfigBuilder slack-mcp server', () => {
  function createMockMcpManager() {
    return {
      getServerConfiguration: vi.fn().mockResolvedValue({}),
      getDefaultAllowedTools: vi.fn().mockReturnValue([]),
    } as any;
  }

  it('registers slack-mcp server when mentionTs differs from threadTs (mid-thread)', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000010.000000',
      user: 'U123',
    });

    expect(config.mcpServers?.['slack-mcp']).toBeDefined();
    expect(config.allowedTools).toContain('mcp__slack-mcp');

    // Verify SLACK_MCP_CONTEXT env is set with correct structure
    const contextStr = internalServerSettings(config.mcpServers?.['slack-mcp'])?.SLACK_MCP_CONTEXT;
    const ctx = JSON.parse(contextStr || '{}');
    expect(ctx.channel).toBe('C123');
    expect(ctx.threadTs).toBe('1700000000.000000');
    expect(ctx.mentionTs).toBe('1700000010.000000');
  });

  it("slack-mcp saves the thread files it downloads in the speaker's uploads directory", async () => {
    const { DATA_DIR } = await import('../env-paths');
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000010.000000',
      user: 'U123',
    });
    expect(internalServerSettings(config.mcpServers?.['slack-mcp'])?.SOMA_DOWNLOAD_DIR).toBe(
      path.join(DATA_DIR, 'U123', 'uploads', 'thread-files'),
    );
  });

  it('slack-mcp lets a non-admin upload only from its own root', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000010.000000',
      user: 'U123',
    });
    const { DATA_DIR } = await import('../env-paths');
    const roots = JSON.parse(internalServerSettings(config.mcpServers?.['slack-mcp'])?.SOMA_UPLOAD_ROOTS ?? '[]');
    // Its own root, and its uploads directory, so a downloaded thread file can be sent on.
    expect(roots).toEqual([path.join('/tmp', 'U123'), path.join(DATA_DIR, 'U123', 'uploads')]);
  });

  it('slack-mcp holds a sandboxed admin to its own roots too, and opens /tmp only to an admin running without one', async () => {
    const { resetAdminUsersCache } = await import('../admin-utils');
    const { userSettingsStore } = await import('../user-settings-store');
    const { DATA_DIR } = await import('../env-paths');
    vi.stubEnv('ADMIN_USERS', 'UADMIN0001');
    vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', '');
    resetAdminUsersCache();
    const off = vi.spyOn(userSettingsStore, 'getUserSandboxDisabled');
    const build = async (more: { projectTask?: true } = {}) =>
      internalServerSettings(
        (
          await new McpConfigBuilder(createMockMcpManager()).buildConfig({
            channel: 'C123',
            threadTs: '1700000000.000000',
            user: 'UADMIN0001',
            ...more,
          })
        ).mcpServers?.['slack-mcp'],
      ) ?? {};
    const ownRoots = [path.join('/tmp', 'UADMIN0001'), path.join(DATA_DIR, 'UADMIN0001', 'uploads')];
    try {
      // Sandboxed: its reads stop at its own area, so do its uploads.
      off.mockReturnValue(false);
      let env = await build();
      expect(JSON.parse(env.SOMA_UPLOAD_ROOTS ?? '[]')).toEqual(ownRoots);
      expect(env.SOMA_UPLOAD_EXTRA_ROOTS).toBeUndefined();
      // Off requested on a host that does not allow it: still sandboxed, still only its own roots.
      off.mockReturnValue(true);
      env = await build();
      expect(JSON.parse(env.SOMA_UPLOAD_ROOTS ?? '[]')).toEqual(ownRoots);
      expect(env.SOMA_UPLOAD_EXTRA_ROOTS).toBeUndefined();
      // Sandbox off on a host that allows it: the /tmp rule, plus its uploads directory.
      vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', 'true');
      env = await build();
      expect(env.SOMA_UPLOAD_ROOTS).toBeUndefined();
      expect(JSON.parse(env.SOMA_UPLOAD_EXTRA_ROOTS ?? '[]')).toEqual([path.join(DATA_DIR, 'UADMIN0001', 'uploads')]);
      // A project's task runs in the sandbox all the same.
      env = await build({ projectTask: true });
      expect(JSON.parse(env.SOMA_UPLOAD_ROOTS ?? '[]')).toEqual(ownRoots);
      expect(env.SOMA_UPLOAD_EXTRA_ROOTS).toBeUndefined();
    } finally {
      off.mockRestore();
      vi.unstubAllEnvs();
      resetAdminUsersCache();
    }
  });

  it('gives slack-mcp the way to ask for a cron job\u2019s output channels, on that job\u2019s turn only (#1584)', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const turn = { channel: 'C123', threadTs: '1700000000.000000', user: 'U123' };
    const toolsOf = async (context: Parameters<typeof builder.buildConfig>[0]) => {
      const { mcpServers } = await builder.buildConfig(context);
      const { instance } = mcpServers?.['slack-mcp'] as unknown as { instance: SlackMcpServer };
      return instance.defineTools().map((tool) => tool.name);
    };
    const jobOutput = () => ({ id: 'j1', job: 'report', owner: 'U123', channels: ['C0A'] });
    expect(await toolsOf({ ...turn, jobOutput })).toContain('post_channel_message');
    expect(await toolsOf(turn)).not.toContain('post_channel_message');
  });

  it('passes both work and source thread in SLACK_MCP_CONTEXT when bot migrates to new thread', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    // After bot-initiated thread migration:
    // - threadTs = NEW thread ts (where bot posts replies) = work thread
    // - sourceThreadTs = ORIGINAL thread ts (where mention occurred) = source thread
    const config = await builder.buildConfig({
      channel: 'C_NEW',
      threadTs: '1700000099.000000', // NEW thread (work)
      mentionTs: '1700000010.000000', // original mention
      sourceThreadTs: '1700000000.000000', // ORIGINAL thread (source)
      sourceChannel: 'C_ORIGINAL',
      user: 'U123',
    });

    expect(config.mcpServers?.['slack-mcp']).toBeDefined();

    const contextStr = internalServerSettings(config.mcpServers?.['slack-mcp'])?.SLACK_MCP_CONTEXT;
    const ctx = JSON.parse(contextStr || '{}');
    // Work thread is primary (channel + threadTs)
    expect(ctx.channel).toBe('C_NEW');
    expect(ctx.threadTs).toBe('1700000099.000000');
    expect(ctx.mentionTs).toBe('1700000010.000000');
    // Source thread passed separately
    expect(ctx.sourceChannel).toBe('C_ORIGINAL');
    expect(ctx.sourceThreadTs).toBe('1700000000.000000');
  });

  // The first turn of a session started by a channel message runs at the thread root. Without slack-mcp there
  // it has no send_file / send_media / send_link, so its videos, audio and links never reach the dashboard's
  // 산출물 — models fell back to uploading with their own Slack API calls, which nothing records.
  it('registers slack-mcp at the thread root too (mentionTs === threadTs): every Slack turn can send files', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000000.000000',
      user: 'U123',
    });

    expect(config.mcpServers?.['slack-mcp']).toBeDefined();
    expect(config.allowedTools).toContain('mcp__slack-mcp');
    const ctx = JSON.parse(internalServerSettings(config.mcpServers?.['slack-mcp'])?.SLACK_MCP_CONTEXT || '{}');
    expect(ctx).toMatchObject({ channel: 'C123', threadTs: '1700000000.000000', mentionTs: '1700000000.000000' });
  });

  it('registers slack-mcp when mentionTs is absent but the thread is known', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      user: 'U123',
    });

    expect(config.mcpServers?.['slack-mcp']).toBeDefined();
    expect(config.allowedTools).toContain('mcp__slack-mcp');
  });

  it('does NOT register slack-mcp without a thread to send into', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({ channel: 'C123', user: 'U123' });

    expect(config.mcpServers?.['slack-mcp']).toBeUndefined();
    expect(config.allowedTools).not.toContain('mcp__slack-mcp');
  });

  it('isMidThreadMention still tells a mid-thread mention from the thread root (the thread-awareness hint)', () => {
    expect(isMidThreadMention({ threadTs: '1.0', mentionTs: '2.0' })).toBe(true);
    expect(isMidThreadMention({ threadTs: '1.0', mentionTs: '1.0' })).toBe(false);
    expect(isMidThreadMention({ threadTs: '1.0' })).toBe(false);
  });

  it('gives slack-mcp the bot token, and leaves the server out of the turn when the bot has none', async () => {
    const context = { channel: 'C123', threadTs: '1700000000.000000', mentionTs: '1700000010.000000', user: 'U123' };
    const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig(context);
    expect(internalServerSettings(config.mcpServers?.['slack-mcp'])?.SLACK_BOT_TOKEN).toBe('xoxb-builder-test');

    vi.stubEnv('SLACK_BOT_TOKEN', '');
    try {
      const without = await new McpConfigBuilder(createMockMcpManager()).buildConfig(context);
      expect(without.mcpServers?.['slack-mcp']).toBeUndefined();
      expect(without.mcpServers?.cron).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('#1074 — slack-mcp knows the session artifact index and the display language', () => {
  const manager = () =>
    ({
      getServerConfiguration: vi.fn().mockResolvedValue({}),
      getDefaultAllowedTools: vi.fn().mockReturnValue([]),
    }) as any;

  it('passes SOMA_ARTIFACT_INDEX for the conversation and SOMA_DISPLAY_LANG for the speaker', async () => {
    const { userSettingsStore } = await import('../user-settings-store');
    const spy = vi.spyOn(userSettingsStore, 'getUserDisplayLanguage').mockReturnValue('en');
    try {
      const config = await new McpConfigBuilder(manager()).buildConfig({
        channel: 'C123',
        threadTs: '1700000000.000000',
        mentionTs: '1700000010.000000',
        user: 'U123',
        conversationId: 'conv-1074',
      });
      const env = internalServerSettings(config.mcpServers?.['slack-mcp']);
      expect(env?.SOMA_ARTIFACT_INDEX).toMatch(/[/\\]artifacts[/\\]conv-1074[/\\]index\.json$/);
      expect(env?.SOMA_DISPLAY_LANG).toBe('en');
      expect(spy).toHaveBeenCalledWith('U123');
    } finally {
      spy.mockRestore();
    }
  });

  it('no conversation (or an unsafe id) → no index: slack-mcp claims no version', async () => {
    for (const conversationId of [undefined, '../etc']) {
      const config = await new McpConfigBuilder(manager()).buildConfig({
        channel: 'C123',
        threadTs: '1700000000.000000',
        mentionTs: '1700000010.000000',
        user: 'U123',
        ...(conversationId ? { conversationId } : {}),
      });
      expect(internalServerSettings(config.mcpServers?.['slack-mcp'])).not.toHaveProperty('SOMA_ARTIFACT_INDEX');
    }
  });
});

describe('McpConfigBuilder server-tools wiring', () => {
  // CONFIG_FILE is resolved at module load from env-paths.
  // hasServerToolsConfig() reads that file with fs.readFileSync.
  // We test by writing actual temp config files and overriding CONFIG_FILE via vi.mock.

  // Since CONFIG_FILE is a constant from env-paths, and hasServerToolsConfig catches errors,
  // we verify the conditional wiring indirectly: when hasServerToolsConfig returns false
  // (default — CONFIG_FILE points to non-existent or empty file), server-tools should not appear.

  function createMockMcpManager() {
    return {
      getServerConfiguration: vi.fn().mockResolvedValue({}),
      getDefaultAllowedTools: vi.fn().mockReturnValue([]),
    } as any;
  }

  it('does NOT include mcp__server-tools when config file has no server-tools section', async () => {
    // CONFIG_FILE is mocked to non-existent path via vi.mock('./env-paths')
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({ channel: 'C1', user: 'U1' });

    expect(config.mcpServers?.['server-tools']).toBeUndefined();
    expect(config.allowedTools).not.toContain('mcp__server-tools');
  });

  it('always includes Skill, EnterPlanMode, ExitPlanMode in allowedTools', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({ channel: 'C1', user: 'U1' });

    expect(config.allowedTools).toContain('Skill');
    expect(config.allowedTools).toContain('EnterPlanMode');
    expect(config.allowedTools).toContain('ExitPlanMode');
  });
});

describe('McpConfigBuilder', () => {
  it('injects model-command server and allowed tool when Slack context is provided', async () => {
    const mcpManager = {
      getServerConfiguration: vi.fn().mockResolvedValue({
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        },
      }),
      getDefaultAllowedTools: vi.fn().mockReturnValue(['mcp__filesystem']),
    } as any;

    const builder = new McpConfigBuilder(mcpManager);
    const config = await builder.buildConfig(
      {
        channel: 'C123',
        threadTs: '171.001',
        user: 'U_model_command_test_user',
      },
      {
        channel: 'C123',
        threadTs: '171.001',
        user: 'U_model_command_test_user',
        session: {
          issues: [],
          prs: [],
          docs: [],
          active: {},
          instructions: [],
          sequence: 7,
        },
      },
    );

    expect(config.mcpServers).toBeDefined();
    expect(config.mcpServers?.['model-command']).toBeDefined();
    expect(config.allowedTools).toContain('mcp__model-command');

    const rawContext = internalServerSettings(config.mcpServers?.['model-command'])?.SOMA_COMMAND_CONTEXT;
    const parsedContext = JSON.parse(rawContext || '{}');
    expect(parsedContext.channel).toBe('C123');
    expect(parsedContext.session?.sequence).toBe(7);
  });
});
