import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebClient } from '@slack/web-api';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpManager } from '../mcp-manager';

// A real directory, not `/tmp/...`: the bot's dev-tools hosts.yml is written under DATA_DIR by the symlink-hardened
// writer, and on macOS `/tmp` is a symlink.
const { E2E_DATA_DIR } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { E2E_DATA_DIR: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'packages-srp-e2e-data-'))) };
});
afterAll(() => fs.rmSync(E2E_DATA_DIR, { recursive: true, force: true }));

const { sharedStore } =
  require('@soma/process-shared/permission/shared-store.js') as typeof import('somalib/permission/shared-store');
const { SlackPermissionMessenger } =
  require('@soma/process-shared/permission/slack-messenger.js') as typeof import('somalib/permission/slack-messenger');

vi.mock('../env-paths', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../env-paths')>();
  return {
    ...orig,
    CONFIG_FILE: '/tmp/__nonexistent_packages_srp_e2e_config__.json',
    DATA_DIR: E2E_DATA_DIR,
  };
});

import { isAdminUser, resetAdminUsersCache } from '../admin-utils';
import { clearAgentGhConfigDir, getAgentGhConfigDir, writeAgentGhHosts } from '../github/agent-gh-config';
import { Logger } from '../logger';
import { McpConfigBuilder } from '../mcp-config-builder';

// Token-shaped fixtures, assembled so no scanner reads them as real credentials.
const BOT_APP_TOKEN = ['ghs', 'e2eE2eE2'.repeat(5)].join('_');
const SOMEONE_ELSES_TOKEN = ['gho', 'Pp7Qq6Rr'.repeat(4)].join('_');

function createMockMcpManager(): McpManager {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
}

function executablePath(server: { args?: string[] }): string {
  const args = server.args ?? [];
  return args[args.length - 1] ?? '';
}

describe('McpConfigBuilder internal MCP servers e2e', () => {
  it("hands the permission server who the admins are: the agent's environment carries none of the bot's", async () => {
    const saved = process.env.ADMIN_USERS;
    const { resetAdminUsersCache } = await import('../admin-utils');
    process.env.ADMIN_USERS = 'UADMIN0001, UADMIN0002';
    resetAdminUsersCache();
    try {
      const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig({
        channel: 'C123',
        threadTs: '1700000000.000000',
        user: 'U123',
      });
      expect(config.mcpServers?.['mcp-tool-permission'].env.ADMIN_USERS).toBe('UADMIN0001,UADMIN0002');
    } finally {
      if (saved === undefined) delete process.env.ADMIN_USERS;
      else process.env.ADMIN_USERS = saved;
      resetAdminUsersCache();
    }
  });

  it('wires the main Slack-context MCP capabilities with stable env and allowed-tool contracts', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    builder.setAgentConfigs({
      reviewer: {
        promptDir: '/tmp/prompts',
        persona: 'reviewer',
        description: 'Review agent',
        model: 'sonnet',
        token: 'must-not-leak',
      },
    });

    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000010.000000',
      sourceThreadTs: '1699999999.000000',
      sourceChannel: 'C999',
      user: 'U123',
    });

    expect(Object.keys(config.mcpServers ?? {}).sort()).toEqual([
      'agent',
      'cron',
      'mcp-tool-permission',
      'model-command',
      'permission-prompt',
      'slack-mcp',
      'user-action',
      'work-queue',
    ]);

    expect(config.allowedTools).toEqual(
      expect.arrayContaining([
        'Skill',
        'mcp__agent',
        'mcp__cron',
        'mcp__mcp-tool-permission',
        'mcp__model-command',
        'mcp__permission-prompt__permission_prompt',
        'mcp__slack-mcp',
        'mcp__user-action',
        'mcp__work-queue',
        'EnterPlanMode',
        'ExitPlanMode',
      ]),
    );
    expect(config.disallowedTools).toEqual(['AskUserQuestion', 'CronCreate', 'CronDelete', 'CronList']);

    const servers = config.mcpServers;
    if (!servers) {
      throw new Error('Expected internal MCP servers to be configured');
    }
    expect(path.basename(executablePath(servers.agent))).toMatch(/^agent-mcp-server\.(ts|js)$/);
    expect(path.basename(executablePath(servers.cron))).toMatch(/^cron-mcp-server\.(ts|js)$/);
    expect(path.basename(executablePath(servers['model-command']))).toMatch(/^model-command-mcp-server\.(ts|js)$/);
    expect(path.basename(executablePath(servers['slack-mcp']))).toMatch(/^slack-mcp-server\.(ts|js)$/);
    expect(path.basename(executablePath(servers['user-action']))).toMatch(/^user-action-mcp-server\.(ts|js)$/);
    // .prd/37 §3 — the work-queue server knows the thread it lines up for (the model cannot name another one).
    expect(path.basename(executablePath(servers['work-queue']))).toMatch(/^work-queue-mcp-server\.(ts|js)$/);
    expect(JSON.parse(servers['work-queue'].env.SOMA_WORK_QUEUE_CONTEXT)).toEqual({
      user: 'U123',
      channel: 'C123',
      threadTs: '1700000000.000000',
    });
    expect(servers['work-queue'].env.SOMA_DATA_DIR).toEqual(expect.any(String));
    expect(servers['work-queue'].env.SOMA_CONFIG_FILE).toEqual(expect.any(String));
    expect(servers['permission-prompt']).toMatchObject({
      type: 'sdk',
      name: 'permission-prompt',
      instance: expect.any(Object),
    });
    expect(path.basename(executablePath(servers['mcp-tool-permission']))).toMatch(
      /^mcp-tool-permission-mcp-server\.(ts|js)$/,
    );

    expect(JSON.parse(servers['model-command'].env.SOMA_COMMAND_CONTEXT)).toEqual({
      channel: 'C123',
      threadTs: '1700000000.000000',
      user: 'U123',
    });
    // One grants file: the child writes where the main process reads (#621).
    expect(servers['mcp-tool-permission'].env.SOMA_DATA_DIR).toBe(E2E_DATA_DIR);
    expect(JSON.parse(servers.cron.env.SOMA_CRON_CONTEXT)).toEqual({
      channel: 'C123',
      threadTs: '1700000000.000000',
      user: 'U123',
      isAdmin: false,
    });
    expect(JSON.parse(servers['slack-mcp'].env.SLACK_MCP_CONTEXT)).toEqual({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000010.000000',
      sourceThreadTs: '1699999999.000000',
      sourceChannel: 'C999',
    });
    expect(JSON.parse(servers.agent.env.SOMA_AGENT_CONFIGS)).toEqual({
      reviewer: {
        promptDir: '/tmp/prompts',
        persona: 'reviewer',
        description: 'Review agent',
        model: 'sonnet',
      },
    });
    expect(servers.agent.env.SOMA_AGENT_CONFIGS).not.toContain('must-not-leak');
  });

  it('exposes and invokes permission_prompt immediately through the live in-process MCP server', async () => {
    const sendPermissionRequest = vi
      .spyOn(SlackPermissionMessenger.prototype, 'sendPermissionRequest')
      .mockResolvedValue({});
    const storePendingApproval = vi.spyOn(sharedStore, 'storePendingApproval').mockResolvedValue();
    const waitForPermissionResponse = vi
      .spyOn(sharedStore, 'waitForPermissionResponse')
      .mockResolvedValue({ behavior: 'allow' });
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      user: 'U123',
    });
    const permissionServer = config.mcpServers?.['permission-prompt'];

    expect(permissionServer).toMatchObject({
      type: 'sdk',
      instance: expect.any(Object),
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: 'permission-prompt-options-test',
      version: '1.0.0',
    });
    try {
      await Promise.all([permissionServer.instance.connect(serverTransport), client.connect(clientTransport)]);
      const result = await client.listTools();
      expect(result.tools.map((listedTool) => listedTool.name)).toEqual(['permission_prompt']);

      const input = { command: 'rm -rf /tmp/demo' };
      const callResult = await client.callTool({
        name: 'permission_prompt',
        arguments: { tool_name: 'Bash', input },
      });
      expect(callResult.content).toEqual([{ type: 'text', text: JSON.stringify({ behavior: 'allow' }) }]);
      expect(sendPermissionRequest).toHaveBeenCalledWith(
        { channel: 'C123', threadTs: '1700000000.000000', user: 'U123' },
        expect.any(Array),
        'Bash',
        // SSOT 2026-11-02 — the AI's advice; no advisor is wired in this builder, so none.
        null,
      );
      expect(storePendingApproval).toHaveBeenCalledWith(
        expect.stringMatching(/^approval_/),
        expect.objectContaining({
          tool_name: 'Bash',
          input,
          channel: 'C123',
          thread_ts: '1700000000.000000',
          user: 'U123',
        }),
      );
      expect(waitForPermissionResponse).toHaveBeenCalledWith(
        expect.stringMatching(/^approval_/),
        5 * 60 * 1000,
        expect.any(AbortSignal),
      );
    } finally {
      sendPermissionRequest.mockRestore();
      storePendingApproval.mockRestore();
      waitForPermissionResponse.mockRestore();
      await client.close().catch(() => undefined);
      await permissionServer?.instance?.close().catch(() => undefined);
    }
  });

  // SSOT 2026-11-02 T2 — the entry-point wiring: the builder's advisor reaches the live prompt, asked under the
  // turn's session key (where the policy hook left the escalation's advice), and the card and record carry it.
  it('asks the wired advisor under the turn session key and puts its advice on the card and the record', async () => {
    const sendPermissionRequest = vi
      .spyOn(SlackPermissionMessenger.prototype, 'sendPermissionRequest')
      .mockResolvedValue({});
    const storePendingApproval = vi.spyOn(sharedStore, 'storePendingApproval').mockResolvedValue();
    const waitForPermissionResponse = vi
      .spyOn(sharedStore, 'waitForPermissionResponse')
      .mockResolvedValue({ behavior: 'deny' });
    const advice = { recommendation: 'deny' as const, summary: '데모 폴더를 지웁니다', risk: '되돌릴 수 없습니다' };
    const advisor = vi.fn(async () => advice);
    const builder = new McpConfigBuilder(createMockMcpManager());
    builder.setPermissionAdvisor(advisor);
    const config = await builder.buildConfig(
      { channel: 'C123', threadTs: '1700000000.000000', user: 'U123' },
      undefined,
      {
        origin: 'slack',
        userId: 'U123',
        sessionKey: 'work:C123:1700000000.000000',
        workingDirectory: '/tmp/U123/repo',
        permissionMode: 'auto',
        isAdmin: false,
      } as never,
    );
    const permissionServer = config.mcpServers?.['permission-prompt'];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'permission-advice-test', version: '1.0.0' });
    try {
      await Promise.all([permissionServer.instance.connect(serverTransport), client.connect(clientTransport)]);
      const input = { command: 'rm -rf /tmp/demo' };
      await client.callTool({ name: 'permission_prompt', arguments: { tool_name: 'Bash', input } });
      expect(advisor).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'work:C123:1700000000.000000',
          user: 'U123',
          cwd: '/tmp/U123/repo',
          toolName: 'Bash',
          input,
        }),
      );
      expect(sendPermissionRequest).toHaveBeenCalledWith(expect.any(Object), expect.any(Array), 'Bash', advice);
      expect(storePendingApproval).toHaveBeenCalledWith(
        expect.stringMatching(/^approval_/),
        expect.objectContaining({ advice }),
      );
    } finally {
      sendPermissionRequest.mockRestore();
      storePendingApproval.mockRestore();
      waitForPermissionResponse.mockRestore();
      await client.close().catch(() => undefined);
      await permissionServer?.instance?.close().catch(() => undefined);
    }
  });

  it('cleans up a posted permission request when waiting fails closed', async () => {
    const sendPermissionRequest = vi
      .spyOn(SlackPermissionMessenger.prototype, 'sendPermissionRequest')
      .mockResolvedValue({ channel: 'C-ERROR', ts: '1700000888.000000' });
    const deletePermissionMessage = vi.spyOn(WebClient.prototype, 'apiCall').mockResolvedValue({ ok: true });
    const storePendingApproval = vi.spyOn(sharedStore, 'storePendingApproval');
    const waitForPermissionResponse = vi
      .spyOn(sharedStore, 'waitForPermissionResponse')
      .mockImplementation(async (approvalId) => {
        await sharedStore.storePermissionResponse(approvalId, { behavior: 'deny', message: 'stale response' });
        throw new Error('permission response read failed');
      });
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C-ERROR',
      threadTs: '1700000000.000000',
      user: 'U-ERROR',
    });
    const permissionServer = config.mcpServers?.['permission-prompt'];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: 'permission-prompt-error-cleanup-test',
      version: '1.0.0',
    });
    let approvalId: string | undefined;

    try {
      await Promise.all([permissionServer.instance.connect(serverTransport), client.connect(clientTransport)]);
      const callResult = await client.callTool({
        name: 'permission_prompt',
        arguments: {
          tool_name: 'Bash',
          input: { command: 'rm -rf /tmp/demo' },
        },
      });
      approvalId = storePendingApproval.mock.calls[storePendingApproval.mock.calls.length - 1]?.[0];

      expect(approvalId).toMatch(/^approval_/);
      expect(callResult.content).toEqual([
        {
          type: 'text',
          text: JSON.stringify({
            behavior: 'deny',
            message: 'Error occurred while requesting permission',
          }),
        },
      ]);
      expect(await sharedStore.getPendingApproval(approvalId as string)).toBeNull();
      expect(fs.existsSync(path.join(os.tmpdir(), 'soma-work-store', 'responses', `${approvalId}.json`))).toBe(false);
      expect(deletePermissionMessage).toHaveBeenCalledWith('chat.delete', {
        channel: 'C-ERROR',
        ts: '1700000888.000000',
      });
    } finally {
      if (approvalId) await sharedStore.cleanup(approvalId);
      sendPermissionRequest.mockRestore();
      deletePermissionMessage.mockRestore();
      storePendingApproval.mockRestore();
      waitForPermissionResponse.mockRestore();
      await client.close().catch(() => undefined);
      await permissionServer?.instance?.close().catch(() => undefined);
    }
  });

  it('cancels a pending permission request through the live in-process MCP server', async () => {
    const sendPermissionRequest = vi
      .spyOn(SlackPermissionMessenger.prototype, 'sendPermissionRequest')
      .mockResolvedValue({ channel: 'C-CANCEL', ts: '1700000999.000000' });
    const deletePermissionMessage = vi.spyOn(WebClient.prototype, 'apiCall').mockResolvedValue({ ok: true });
    const storePendingApproval = vi.spyOn(sharedStore, 'storePendingApproval');
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig({
      channel: 'C-CANCEL',
      threadTs: '1700000000.000000',
      user: 'U-CANCEL',
    });
    const permissionServer = config.mcpServers?.['permission-prompt'];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: 'permission-prompt-cancellation-test',
      version: '1.0.0',
    });
    let approvalId: string | undefined;

    try {
      await Promise.all([permissionServer.instance.connect(serverTransport), client.connect(clientTransport)]);
      const abortController = new AbortController();
      const call = client.callTool(
        {
          name: 'permission_prompt',
          arguments: {
            tool_name: 'Bash',
            input: { command: 'rm -rf /tmp/demo' },
          },
        },
        undefined,
        { signal: abortController.signal, timeout: 5 * 60 * 1000 },
      );

      await vi.waitFor(() => {
        expect(storePendingApproval).toHaveBeenCalled();
      });
      approvalId = storePendingApproval.mock.calls[storePendingApproval.mock.calls.length - 1]?.[0];
      expect(approvalId).toMatch(/^approval_/);

      const startedAt = Date.now();
      abortController.abort(new Error('permission request cancelled'));
      await expect(call).rejects.toThrow('permission request cancelled');
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(
        setTimeoutSpy.mock.results.find((result) => result.type === 'return')?.value,
      );
      await vi.waitFor(async () => {
        expect(await sharedStore.getPendingApproval(approvalId as string)).toBeNull();
      });
      await vi.waitFor(() => {
        expect(deletePermissionMessage).toHaveBeenCalledWith('chat.delete', {
          channel: 'C-CANCEL',
          ts: '1700000999.000000',
        });
      });
    } finally {
      if (approvalId) await sharedStore.cleanup(approvalId);
      sendPermissionRequest.mockRestore();
      deletePermissionMessage.mockRestore();
      storePendingApproval.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      await client.close().catch(() => undefined);
      await permissionServer?.instance?.close().catch(() => undefined);
    }
  });

  it('isolates Slack context and SDK server instances per query', async () => {
    const sendPermissionRequest = vi
      .spyOn(SlackPermissionMessenger.prototype, 'sendPermissionRequest')
      .mockResolvedValue({});
    const storePendingApproval = vi.spyOn(sharedStore, 'storePendingApproval').mockResolvedValue();
    const waitForPermissionResponse = vi
      .spyOn(sharedStore, 'waitForPermissionResponse')
      .mockResolvedValue({ behavior: 'allow' });
    const builder = new McpConfigBuilder(createMockMcpManager());
    const [firstConfig, secondConfig] = await Promise.all([
      builder.buildConfig({
        channel: 'C-FIRST',
        threadTs: '171.1',
        user: 'U-FIRST',
      }),
      builder.buildConfig({
        channel: 'C-SECOND',
        threadTs: '172.2',
        user: 'U-SECOND',
      }),
    ]);
    const firstServer = firstConfig.mcpServers?.['permission-prompt'];
    const secondServer = secondConfig.mcpServers?.['permission-prompt'];
    const [firstClientTransport, firstServerTransport] = InMemoryTransport.createLinkedPair();
    const [secondClientTransport, secondServerTransport] = InMemoryTransport.createLinkedPair();
    const firstClient = new Client({
      name: 'permission-prompt-first-query',
      version: '1.0.0',
    });
    const secondClient = new Client({
      name: 'permission-prompt-second-query',
      version: '1.0.0',
    });

    try {
      expect(firstServer.instance).not.toBe(secondServer.instance);
      await Promise.all([
        firstServer.instance.connect(firstServerTransport),
        firstClient.connect(firstClientTransport),
        secondServer.instance.connect(secondServerTransport),
        secondClient.connect(secondClientTransport),
      ]);
      await Promise.all([
        firstClient.callTool({
          name: 'permission_prompt',
          arguments: { tool_name: 'Bash', input: { command: 'first' } },
        }),
        secondClient.callTool({
          name: 'permission_prompt',
          arguments: { tool_name: 'Bash', input: { command: 'second' } },
        }),
      ]);

      expect(sendPermissionRequest).toHaveBeenCalledTimes(2);
      expect(sendPermissionRequest.mock.calls.map(([context]) => context)).toEqual(
        expect.arrayContaining([
          { channel: 'C-FIRST', threadTs: '171.1', user: 'U-FIRST' },
          { channel: 'C-SECOND', threadTs: '172.2', user: 'U-SECOND' },
        ]),
      );
    } finally {
      sendPermissionRequest.mockRestore();
      storePendingApproval.mockRestore();
      waitForPermissionResponse.mockRestore();
      await Promise.all([
        firstClient.close().catch(() => undefined),
        secondClient.close().catch(() => undefined),
        firstServer?.instance?.close().catch(() => undefined),
        secondServer?.instance?.close().catch(() => undefined),
      ]);
    }
  });

  describe('dev-tools: gh as the bot, outside the sandbox', () => {
    const slack = { channel: 'C123', threadTs: '1700000000.000000', user: 'U123' };
    const keys = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_CONFIG_DIR', 'ADMIN_USERS'] as const;
    let saved: Record<string, string | undefined>;
    let dirs: string[];

    beforeEach(() => {
      saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
      for (const key of keys) delete process.env[key];
      process.env.ADMIN_USERS = 'UADMIN0001';
      resetAdminUsersCache();
      clearAgentGhConfigDir();
      dirs = [];
    });
    afterEach(() => {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      resetAdminUsersCache();
      clearAgentGhConfigDir();
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.join(E2E_DATA_DIR, 'dev-tools-gh'), { recursive: true, force: true });
    });

    /** Serves a bot-owned hosts.yml the way the App token refresh does. */
    async function serveBotGhConfig(): Promise<string> {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-e2e-')));
      dirs.push(dir);
      await writeAgentGhHosts(dir, BOT_APP_TOKEN);
      return dir;
    }

    /**
     * The SDK hands every MCP server config to the CLI on its command line (`--mcp-config <json>`), where other
     * processes can read it: no server's env or args may carry the GitHub token, or anything token-shaped.
     */
    function expectNoGithubTokenInServerConfigs(config: {
      mcpServers?: Record<string, { env?: unknown; args?: unknown }>;
    }): void {
      for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
        const visible = JSON.stringify({ env: server.env ?? {}, args: server.args ?? [] });
        expect(visible, name).not.toContain(BOT_APP_TOKEN);
        expect(visible, name).not.toMatch(/gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/);
      }
    }

    it('a non-admin Slack turn gets dev-tools and mcp__dev-tools when the bot GitHub config dir is served', async () => {
      const dir = await serveBotGhConfig();
      // The served dir wins over the token, as it does for agent shells (query-env-builder).
      process.env.GITHUB_TOKEN = BOT_APP_TOKEN;
      process.env.GH_TOKEN = SOMEONE_ELSES_TOKEN;
      expect(isAdminUser(slack.user)).toBe(false);
      const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig(slack);
      const server = config.mcpServers?.['dev-tools'];
      expect(server).toBeDefined();
      expect(path.basename(executablePath(server))).toMatch(/^dev-tools-mcp-server\.(ts|js)$/);
      expect(server.env).toEqual({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: dir });
      expect(config.allowedTools).toContain('mcp__dev-tools');
      expectNoGithubTokenInServerConfigs(config);
      // The served dir is used as is: nothing is written for dev-tools.
      expect(fs.existsSync(devToolsDir())).toBe(false);
    });

    const devToolsDir = () => path.join(E2E_DATA_DIR, 'dev-tools-gh');
    const hostsYaml = (token: string) =>
      `github.com:\n    oauth_token: ${token}\n    user: x-access-token\n    git_protocol: https\n`;

    it("without a served dir, the daemon's own GITHUB_TOKEN goes into a bot-owned hosts.yml under DATA_DIR", async () => {
      process.env.GITHUB_TOKEN = BOT_APP_TOKEN;
      process.env.GH_TOKEN = SOMEONE_ELSES_TOKEN;
      process.env.GH_CONFIG_DIR = '/tmp/someone-elses-gh';
      const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig(slack);
      // One identity source for the server: a directory. The token itself is in no server's config.
      expect(config.mcpServers?.['dev-tools'].env).toEqual({ SOMA_DEV_TOOLS_GH_CONFIG_DIR: devToolsDir() });
      expect(config.allowedTools).toContain('mcp__dev-tools');
      expectNoGithubTokenInServerConfigs(config);
      const file = path.join(devToolsDir(), 'hosts.yml');
      expect(fs.readFileSync(file, 'utf8')).toBe(hostsYaml(BOT_APP_TOKEN));
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(devToolsDir()).mode & 0o777).toBe(0o700);
      // Agent shells keep what they had: this dir is the dev-tools server's, not served as their GH_CONFIG_DIR.
      expect(getAgentGhConfigDir()).toBeUndefined();
    });

    it('rewrites the bot hosts.yml only when it changed, and restores its mode', async () => {
      process.env.GITHUB_TOKEN = BOT_APP_TOKEN;
      const builder = new McpConfigBuilder(createMockMcpManager());
      await builder.buildConfig(slack);
      const file = path.join(devToolsDir(), 'hosts.yml');
      const first = fs.statSync(file).ino;
      await builder.buildConfig(slack);
      expect(fs.statSync(file).ino).toBe(first);
      fs.chmodSync(file, 0o644);
      await builder.buildConfig(slack);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      const second = fs.statSync(file).ino;
      expect(second).not.toBe(first);
      const next = ['ghp', 'nextNext'.repeat(5)].join('_');
      process.env.GITHUB_TOKEN = next;
      await builder.buildConfig(slack);
      expect(fs.readFileSync(file, 'utf8')).toBe(hostsYaml(next));
      expect(fs.statSync(file).ino).not.toBe(second);
    });

    it('a write that fails (a planted symlink, a malformed token) offers no dev-tools and never logs the value', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      try {
        const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-tools-e2e-elsewhere-')));
        dirs.push(elsewhere);
        fs.symlinkSync(elsewhere, devToolsDir());
        process.env.GITHUB_TOKEN = BOT_APP_TOKEN;
        const planted = await new McpConfigBuilder(createMockMcpManager()).buildConfig(slack);
        expect(planted.mcpServers?.['dev-tools']).toBeUndefined();
        expect(planted.allowedTools).not.toContain('mcp__dev-tools');
        expect(fs.readdirSync(elsewhere)).toEqual([]);
        fs.unlinkSync(devToolsDir());

        const malformed = `${BOT_APP_TOKEN}\n    user: someone`;
        process.env.GITHUB_TOKEN = malformed;
        const bad = await new McpConfigBuilder(createMockMcpManager()).buildConfig(slack);
        expect(bad.mcpServers?.['dev-tools']).toBeUndefined();
        expect(bad.allowedTools).not.toContain('mcp__dev-tools');
        expect(fs.existsSync(path.join(devToolsDir(), 'hosts.yml'))).toBe(false);

        const logged = JSON.stringify(warn.mock.calls);
        expect(warn.mock.calls.filter(([message]) => String(message).includes('dev-tools'))).toHaveLength(2);
        expect(logged).not.toContain(BOT_APP_TOKEN);
        expect(logged).not.toContain('e2eE2eE2');
      } finally {
        warn.mockRestore();
      }
    });

    it('no bot identity (only GH_TOKEN or GH_CONFIG_DIR, which may be anyone’s) registers no dev-tools', async () => {
      process.env.GH_TOKEN = SOMEONE_ELSES_TOKEN;
      process.env.GH_CONFIG_DIR = '/tmp/someone-elses-gh';
      const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig(slack);
      expect(config.mcpServers?.['dev-tools']).toBeUndefined();
      expect(config.allowedTools).not.toContain('mcp__dev-tools');
    });

    it('no Slack context registers no dev-tools, identity or not, and writes nothing', async () => {
      await serveBotGhConfig();
      const config = await new McpConfigBuilder(createMockMcpManager()).buildConfig();
      expect(config.mcpServers?.['dev-tools']).toBeUndefined();
      expect(config.allowedTools).not.toContain('mcp__dev-tools');
      clearAgentGhConfigDir();
      process.env.GITHUB_TOKEN = BOT_APP_TOKEN;
      await new McpConfigBuilder(createMockMcpManager()).buildConfig();
      expect(fs.existsSync(devToolsDir())).toBe(false);
    });
  });

  it('does not register permission-prompt or its prompt tool without Slack context', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    const config = await builder.buildConfig();

    expect(config.mcpServers?.['permission-prompt']).toBeUndefined();
    expect(config.permissionPromptToolName).toBeUndefined();
    expect(config.allowedTools).not.toContain('mcp__permission-prompt__permission_prompt');
  });
});
