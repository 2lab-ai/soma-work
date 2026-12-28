/**
 * soma-work's own MCP servers, run in the bot's process. The builder (`mcp-config-builder.ts`) makes a new instance of
 * each for every turn; the Agent SDK connects it (`type: 'sdk'`) and closes it when the turn's query ends.
 *
 * What a process of its own used to hold apart, the constructor's argument holds apart now: an instance knows only the
 * record it was made with — its own settings (for whom the turn runs, which thread, which files) over the agent's
 * reduced environment, which is also all a child process it starts gets. No server reads `process.env`: that is the
 * bot's, with its Slack tokens and its GitHub key.
 */
import { CronMcpServer } from '@soma/mcp-server-cron';
import { DevToolsMcpServer } from '@soma/mcp-server-dev-tools';
import { McpToolPermissionMcpServer } from '@soma/mcp-server-mcp-tool-permission';
import { ModelCommandMcpServer } from '@soma/mcp-server-model-command';
import { PhoneMcpServer } from '@soma/mcp-server-phone';
import { ServerToolsMcpServer } from '@soma/mcp-server-server-tools';
import { type SlackMcpHost, SlackMcpServer } from '@soma/mcp-server-slack-mcp';
import { UserActionMcpServer } from '@soma/mcp-server-user-action';
import { WorkQueueMcpServer } from '@soma/mcp-server-work-queue';
import type { BaseMcpServer, McpServerEnv } from '@soma/process-shared/mcp/base-mcp-server.js';
import { agentChildEnv } from './auth/query-env-builder';

const SERVERS = {
  cron: CronMcpServer,
  'dev-tools': DevToolsMcpServer,
  'mcp-tool-permission': McpToolPermissionMcpServer,
  'model-command': ModelCommandMcpServer,
  phone: PhoneMcpServer,
  'server-tools': ServerToolsMcpServer,
  'slack-mcp': SlackMcpServer,
  'user-action': UserActionMcpServer,
  'work-queue': WorkQueueMcpServer,
} as const satisfies Record<string, new (env: McpServerEnv) => BaseMcpServer>;

export type InternalMcpServerName = keyof typeof SERVERS;

/** An entry of the SDK's `mcpServers`. The SDK calls only `instance.connect`, with its own transport. */
export interface InternalMcpServerConfig {
  readonly type: 'sdk';
  readonly name: InternalMcpServerName;
  readonly instance: BaseMcpServer;
}

/** The names of the settings each instance was given itself — not what it has of the agent's environment. */
const ownNames = new WeakMap<object, readonly string[]>();

/** What the bot's process gives an instance beside its settings: functions, which no setting can carry (.prd/49 §3). */
export type InternalMcpHost = SlackMcpHost;

/** A new instance of `name`, for one turn. Throws when `settings` lack what the server cannot work without. */
export function createInternalMcpServer(
  name: InternalMcpServerName,
  settings: Readonly<Record<string, string>>,
  host: InternalMcpHost = {},
): InternalMcpServerConfig {
  const env = { ...agentChildEnv(), ...settings };
  const instance = name === 'slack-mcp' ? new SlackMcpServer(env, host) : new SERVERS[name](env);
  ownNames.set(instance, Object.keys(settings));
  return { type: 'sdk', name, instance };
}

function instanceOf(config: unknown): BaseMcpServer | undefined {
  const instance = (config as { instance?: unknown } | null | undefined)?.instance;
  return typeof instance === 'object' && instance !== null && ownNames.has(instance)
    ? (instance as BaseMcpServer)
    : undefined;
}

/** The settings an internal server was given itself, as they are now; undefined for any other server. */
export function internalServerSettings(config: unknown): Record<string, string> | undefined {
  const instance = instanceOf(config);
  if (!instance) return undefined;
  const settings: Record<string, string> = {};
  for (const name of ownNames.get(instance) ?? []) {
    const value = instance.env[name];
    if (value !== undefined) settings[name] = value;
  }
  return settings;
}

/**
 * Let a turn's slack-mcp upload from `dirs` too, where the turn is held to a list of folders. `lists`: which of its two
 * lists may take them — the confined session's own (`SOMA_UPLOAD_ROOTS`), and for the copies of a node's files also the
 * unconfined one's extra list; the first the server has. Without one the server confines nothing.
 */
export function addUploadRoots(
  config: unknown,
  dirs: readonly (string | undefined)[],
  lists: ReadonlyArray<'SOMA_UPLOAD_ROOTS' | 'SOMA_UPLOAD_EXTRA_ROOTS'> = ['SOMA_UPLOAD_ROOTS'],
): void {
  const env = instanceOf(config)?.env;
  const list = lists.find((name) => env?.[name]);
  if (!env || !list) return;
  try {
    const roots = JSON.parse(env[list] as string) as string[];
    for (const dir of dirs) {
      if (dir && !roots.includes(dir)) roots.push(dir);
    }
    env[list] = JSON.stringify(roots);
  } catch {
    // Left as built: the server then closes uploads rather than opening them.
  }
}
