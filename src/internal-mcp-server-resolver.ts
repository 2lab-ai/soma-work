import * as fs from 'node:fs';
import * as path from 'node:path';

export type InternalMcpServerName =
  | 'agent'
  | 'cron'
  | 'dev-tools'
  | 'mcp-tool-permission'
  | 'model-command'
  | 'permission'
  | 'phone'
  | 'server-tools'
  | 'slack-mcp'
  | 'user-action'
  | 'work-queue';

export type InternalMcpServerMode = 'source' | 'package';

interface InternalMcpServerSpec {
  dir: string;
  basename: string;
  packageBinSpecifier: string;
}

const INTERNAL_MCP_SERVER_SPECS: Record<InternalMcpServerName, InternalMcpServerSpec> = {
  agent: {
    dir: 'agent',
    basename: 'agent-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-agent/bin',
  },
  cron: {
    dir: 'cron',
    basename: 'cron-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-cron/bin',
  },
  'dev-tools': {
    dir: 'dev-tools',
    basename: 'dev-tools-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-dev-tools/bin',
  },
  'mcp-tool-permission': {
    dir: 'mcp-tool-permission',
    basename: 'mcp-tool-permission-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-mcp-tool-permission/bin',
  },
  'model-command': {
    dir: 'model-command',
    basename: 'model-command-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-model-command/bin',
  },
  permission: {
    dir: 'permission',
    basename: 'permission-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-permission/bin',
  },
  phone: {
    dir: 'phone',
    basename: 'phone-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-phone/bin',
  },
  'server-tools': {
    dir: 'server-tools',
    basename: 'server-tools-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-server-tools/bin',
  },
  'slack-mcp': {
    dir: 'slack-mcp',
    basename: 'slack-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-slack-mcp/bin',
  },
  'user-action': {
    dir: 'user-action',
    basename: 'user-action-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-user-action/bin',
  },
  'work-queue': {
    dir: 'work-queue',
    basename: 'work-queue-mcp-server',
    packageBinSpecifier: '@soma/mcp-server-work-queue/bin',
  },
};

/** Whether `name` is one of soma-work's own MCP servers (a node card relays them to the main side, #1532). */
export function isInternalMcpServerName(name: string): name is InternalMcpServerName {
  return Object.keys(INTERNAL_MCP_SERVER_SPECS).includes(name);
}

/**
 * #1532 (R6) — the command a node CLI starts a relayed MCP server with: `soma-agent mcp-relay <relayId>`. The node
 * agent puts `soma-agent` on the turn's PATH; the server itself runs on the main side.
 */
export const NODE_MCP_RELAY_COMMAND = 'soma-agent';
export const NODE_MCP_RELAY_SUBCOMMAND = 'mcp-relay';

export interface InternalMcpServerCommand {
  command: 'node' | 'npx';
  args: string[];
  mode: InternalMcpServerMode;
  resolvedPath: string;
  triedPaths: string[];
}

export interface InternalMcpServerResolveOptions {
  existsSync?: (candidate: string) => boolean;
  projectRoot?: string;
  requireResolve?: (specifier: string) => string;
  runtimeExt?: '.ts' | '.js';
  mode?: InternalMcpServerMode;
}

function defaultProjectRoot(): string {
  return path.resolve(__dirname, '..');
}

function defaultRuntimeExt(): '.ts' | '.js' {
  return __filename.endsWith('.ts') ? '.ts' : '.js';
}

function defaultMode(runtimeExt: '.ts' | '.js'): InternalMcpServerMode {
  const configured = process.env.SOMA_MCP_SERVER_MODE;
  if (configured === 'source' || configured === 'package') {
    return configured;
  }
  return runtimeExt === '.ts' ? 'source' : 'package';
}

export function resolveInternalMcpServerCommand(
  serverName: InternalMcpServerName,
  options: InternalMcpServerResolveOptions = {},
): InternalMcpServerCommand {
  const spec = INTERNAL_MCP_SERVER_SPECS[serverName];
  const runtimeExt = options.runtimeExt ?? defaultRuntimeExt();
  const mode = options.mode ?? defaultMode(runtimeExt);
  const existsSync = options.existsSync ?? fs.existsSync;

  if (mode === 'package') {
    const requireResolve = options.requireResolve ?? require.resolve;
    const resolvedPath = requireResolve(spec.packageBinSpecifier);
    return {
      command: 'node',
      args: [resolvedPath],
      mode,
      resolvedPath,
      triedPaths: [spec.packageBinSpecifier],
    };
  }

  const projectRoot = options.projectRoot ?? defaultProjectRoot();
  const basePath = path.join(projectRoot, 'packages', 'mcp-servers', spec.dir, spec.basename);
  const preferredPath = `${basePath}${runtimeExt}`;
  const fallbackExt = runtimeExt === '.ts' ? '.js' : '.ts';
  const fallbackPath = `${basePath}${fallbackExt}`;
  const triedPaths = [preferredPath, fallbackPath];

  if (existsSync(preferredPath)) {
    return {
      command: 'npx',
      args: ['tsx', preferredPath],
      mode,
      resolvedPath: preferredPath,
      triedPaths,
    };
  }

  if (existsSync(fallbackPath)) {
    return {
      command: 'npx',
      args: ['tsx', fallbackPath],
      mode,
      resolvedPath: fallbackPath,
      triedPaths,
    };
  }

  throw new Error(`Internal MCP server not found for ${serverName}. Tried: ${triedPaths.join(', ')}`);
}
