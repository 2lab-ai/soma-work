import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../env-paths')>();
  return {
    ...orig,
    CONFIG_FILE: '/tmp/__nonexistent_packages_srp_contract_config__.json',
    DATA_DIR: '/tmp/packages-srp-contract-data',
  };
});

import { McpConfigBuilder } from '../mcp-config-builder';
import type { McpManager } from '../mcp-manager';

const repoRoot = path.resolve(__dirname, '..', '..');

const internalServers = [
  { id: 'agent', dir: 'agent', basename: 'agent-mcp-server' },
  { id: 'cron', dir: 'cron', basename: 'cron-mcp-server' },
  { id: 'dev-tools', dir: 'dev-tools', basename: 'dev-tools-mcp-server' },
  { id: 'mcp-tool-permission', dir: 'mcp-tool-permission', basename: 'mcp-tool-permission-mcp-server' },
  { id: 'model-command', dir: 'model-command', basename: 'model-command-mcp-server' },
  { id: 'permission', dir: 'permission', basename: 'permission-mcp-server' },
  { id: 'phone', dir: 'phone', basename: 'phone-mcp-server' },
  { id: 'server-tools', dir: 'server-tools', basename: 'server-tools-mcp-server' },
  { id: 'slack-mcp', dir: 'slack-mcp', basename: 'slack-mcp-server' },
  { id: 'user-action', dir: 'user-action', basename: 'user-action-mcp-server' },
  { id: 'work-queue', dir: 'work-queue', basename: 'work-queue-mcp-server' },
] as const;

interface PackageJson {
  name?: string;
  main?: string;
  exports?: Record<string, string>;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  workspaces?: string[];
}

function createMockMcpManager(): McpManager {
  return {
    getServerConfiguration: vi.fn().mockResolvedValue({}),
    getDefaultAllowedTools: vi.fn().mockReturnValue([]),
  } as unknown as McpManager;
}

function readJson(filePath: string): PackageJson {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as PackageJson;
}

function listTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listTsFiles(fullPath));
    } else if (entry.name.endsWith('.ts')) {
      result.push(fullPath);
    }
  }
  return result;
}

describe('packages SRP Phase 0 package contract', () => {
  it('declares process-shared and every internal MCP server as workspace packages the bot imports', () => {
    const rootPackage = readJson(path.join(repoRoot, 'package.json'));
    expect(rootPackage.workspaces).toEqual(expect.arrayContaining(['packages/*', 'packages/mcp-servers/*']));

    const processSharedPackage = readJson(path.join(repoRoot, 'packages/process-shared/package.json'));
    expect(processSharedPackage.name).toBe('@soma/process-shared');
    expect(processSharedPackage.main).toBe('./dist/index.js');
    expect(processSharedPackage.exports).toMatchObject({
      '.': './dist/index.js',
      './*': './dist/*',
    });

    for (const server of internalServers) {
      const packageJson = readJson(path.join(repoRoot, 'packages/mcp-servers', server.dir, 'package.json'));
      expect(packageJson.name).toBe(`@soma/mcp-server-${server.id}`);
      // One entry, imported by the bot. No `bin`: nothing starts a server as a process of its own.
      expect(packageJson.exports).toEqual({ '.': `./dist/${server.basename}.js` });
      expect(packageJson.bin).toBeUndefined();
      expect(packageJson.dependencies).toHaveProperty('@soma/process-shared');
    }
  });

  it('keeps MCP server packages off legacy app/shared source paths', () => {
    const packageServerRoot = path.join(repoRoot, 'packages/mcp-servers');
    const offenders = listTsFiles(packageServerRoot).flatMap((filePath) => {
      const source = fs.readFileSync(filePath, 'utf8');
      const matches = source.match(/(\.\.\/\.\.\/src\/|\.\.\/_shared|somalib\/)/g) ?? [];
      return matches.map((match) => `${path.relative(repoRoot, filePath)} -> ${match}`);
    });

    expect(offenders).toEqual([]);
  });

  it('a server lives in the bot: no stdio transport, no signal handler, no process exit, no bot env, no blocking child', () => {
    const offenders = listTsFiles(path.join(repoRoot, 'packages/mcp-servers'))
      .concat(listTsFiles(path.join(repoRoot, 'packages/process-shared/src/mcp')))
      .filter((filePath) => !filePath.endsWith('.test.ts') && !filePath.includes(`${path.sep}dist${path.sep}`))
      .flatMap((filePath) => {
        const source = fs.readFileSync(filePath, 'utf8');
        const matches =
          source.match(
            /StdioServerTransport|process\.(?:exit|on|once|env\b)|require\.main|(?:spawn|exec|execFile)Sync\(/g,
          ) ?? [];
        return matches.map((match) => `${path.relative(repoRoot, filePath)} -> ${match}`);
      })
      // The base class names it to say no server reads it; the logger reads DEBUG, the process's own log level.
      .filter(
        (o) => !/^packages\/process-shared\/src\/mcp\/(base-mcp-server|server-logger)\.ts -> process\.env$/.test(o),
      );

    expect(offenders).toEqual([]);
  });

  it('builds every internal MCP server as an instance in the bot, none as a command to start', async () => {
    const builder = new McpConfigBuilder(createMockMcpManager());
    builder.setAgentConfigs({
      reviewer: {
        promptDir: '/tmp/prompts',
        persona: 'reviewer',
        description: 'Review agent',
        model: 'sonnet',
      },
    });

    const config = await builder.buildConfig({
      channel: 'C123',
      threadTs: '1700000000.000000',
      mentionTs: '1700000010.000000',
      user: 'U123',
    });

    const servers = Object.entries(config.mcpServers ?? {});
    expect(servers.length).toBeGreaterThan(5);
    for (const [name, server] of servers) {
      expect(server, name).toMatchObject({ type: 'sdk', name, instance: expect.any(Object) });
      expect(server, name).not.toHaveProperty('command');
    }
  });
});
