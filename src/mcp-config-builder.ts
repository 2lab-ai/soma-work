/**
 * McpConfigBuilder - Builds MCP server configuration for Claude queries
 * Extracted from claude-handler.ts (Phase 5.3)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { McpSdkServerConfigWithInstance, McpStdioServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import {
  createPermissionPromptHandler,
  type PermissionAdviceRequest,
  type PermissionRequestContext,
} from '@soma/mcp-server-permission';
import type { ModelCommandContext } from 'somalib/model-commands/types';
import type { PermissionAdvice } from 'somalib/permission/shared-store';
import { z } from 'zod';
import { getAdminUsers, isAdminUser } from './admin-utils';
import type { ExecutionContext } from './agent-runtime/execution-context';
import { NO_CONTEXT_PERMISSION_MODE, type PermissionMode } from './agent-runtime/policy/permission-mode';
import { substituteEnvVars } from './config-env-substitution';
import { getArtifactStore } from './conversation/artifacts';
import { CONFIG_FILE, DATA_DIR, SECRETS_DIR } from './env-paths';
import { isEnvironmentUser } from './env-users';
import { getAgentGhConfigDir, writeGhHostsFile } from './github/agent-gh-config';
import { NATIVE_BYPASS_TOOLS } from './hooks/bypass-permission-guard';
import {
  type InternalMcpServerCommand,
  type InternalMcpServerName,
  isInternalMcpServerName,
  NODE_MCP_RELAY_COMMAND,
  NODE_MCP_RELAY_SUBCOMMAND,
  resolveInternalMcpServerCommand,
} from './internal-mcp-server-resolver';
import { Logger } from './logger';
import type { McpManager } from './mcp-manager';
import { mcpToolGrantStore } from './mcp-tool-grant-store';
import {
  getPermissionGatedServers,
  levelSatisfies,
  loadMcpToolPermissions,
  type McpToolPermissionConfig,
  type PermissionLevel,
} from './mcp-tool-permission-config';
import { isSafePathSegment, normalizeTmpPath } from './path-utils';
import { launchedFrom, launchFrom, MCP_LAUNCH_DIR } from './sandbox/mcp-launch-dir';
import { sandboxOffFor } from './sandbox/sandbox-state';
import { userUploadsDir } from './sandbox/tenant-read-boundary';
import { attachesEpicServer, buildEpicServer, EPIC_SERVER } from './task-turn/epic-server';
import { attachesPlanServer, buildPlanServer, PLAN_SERVER } from './task-turn/plan-server';
import { userSettingsStore } from './user-settings-store';

/** Native SDK tools that require terminal interaction — disallowed in Slack context */
const NATIVE_INTERACTIVE_TOOLS = ['AskUserQuestion'];

/**
 * Native SDK cron tools — disallowed to prevent conflict with soma's managed CronScheduler.
 * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 1
 */
const NATIVE_CRON_TOOLS = ['CronCreate', 'CronDelete', 'CronList'];

/**
 * Who a session runs for, as the audit ledger records it (server-tools, the dev-tools account path and phone): a
 * well-formed Slack user ID (as Slack signed it), or a configured environment user (`env:<name>`). Only the host starts
 * an environment user's session — an approved handoff of its skill or a fire of its cron — and no Slack ID contains
 * ':'. Without a requester, PR approvals and merges, login, cf_api writes and phone calls refuse, so an environment
 * user could not do the work it exists for.
 */
function sessionRequester(slackContext?: { user?: string }): string | undefined {
  const user = slackContext?.user;
  return user && (/^[UW][A-Z0-9]+$/.test(user) || isEnvironmentUser(user)) ? user : undefined;
}

/**
 * #1532 — the env names this builder fills with identifiers, paths and contexts — never a credential. Of a node
 * card's relayed servers, every other env value is a secret of the spawn frame (deny by default: a credential under any
 * name — `DATABASE_URL`, an unknown one — is searched for and refused, `relayedValues` in `remote-node/node-turns.ts`).
 * A new env name the builder emits for something that is not a credential goes here, or every Slack node turn whose
 * frame happens to carry that value (server-tools' `SOMA_REQUESTER` is the speaker's id, also in `/tmp/<id>`) is
 * refused. `node-turns.mcp-builder.test.ts` holds the builder's output to this list.
 */
export const BUILDER_NON_SECRET_ENV_NAMES: ReadonlySet<string> = new Set([
  'ADMIN_USERS',
  'SLACK_CONTEXT',
  'SLACK_MCP_CONTEXT',
  'SOMA_AGENT_CONFIGS',
  'SOMA_ARTIFACT_INDEX',
  'SOMA_AUDIT_DIR',
  'SOMA_COMMAND_CONTEXT',
  'SOMA_CONFIG_FILE',
  'SOMA_CRON_CONTEXT',
  'SOMA_DATA_DIR',
  'SOMA_DISPLAY_LANG',
  'SOMA_DOWNLOAD_DIR',
  'SOMA_PHONE_CONTEXT',
  'SOMA_PHONE_DIR',
  'SOMA_REQUESTER',
  'SOMA_SECRETS_DIR',
  'SOMA_UPLOAD_EXTRA_ROOTS',
  'SOMA_UPLOAD_ROOTS',
  'SOMA_WORK_QUEUE_CONTEXT',
  'SSH_AUTH_SOCK',
]);

/** #1532 — one MCP server of a node card that runs on the main side, reached through a relay. */
export interface NodeMcpRelay {
  /** The id the node CLI's config names it by (`soma-agent mcp-relay <relayId>`). */
  readonly relayId: string;
  /** The server's name in the turn's MCP config: its tools are `mcp__<server>__<tool>`. */
  readonly server: string;
  /** The server's real config — its command, URL, env and headers. Never sent to the node. */
  readonly config: Readonly<Record<string, unknown>>;
}

/** #1532 — a node card's MCP servers, split by where they run. */
export interface NodeMcpServers {
  /**
   * What the node CLI's config gets: in-process (SDK) servers, the relays, and servers that carry nothing of ours —
   * every stdio one started from `/` (review round 4 of #1564).
   */
  readonly servers: Record<string, unknown>;
  readonly relays: NodeMcpRelay[];
  /** Review round 4 of #1564 — the stdio servers that could not be made to start from `/`: not given to the node. */
  readonly turnedOff: readonly string[];
}

function hasEntries(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0;
}

/** A word naming a credential, in a flag or a URL query name. */
const CREDENTIAL_WORD =
  /(?:token|secret|passw(?:or)?d|passwd|pwd|api[-_]?key|apikey|access[-_]?key|private[-_]?key|auth|credential|signature|session[-_]?id|client[-_]?secret|bearer|\bkey\b|[-_]key$|^key)/i;
/** Values that look like a credential by their shape alone (GitHub, Slack, OpenAI-style, AWS access key ids, JWTs). */
const CREDENTIAL_SHAPE =
  /^(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpors]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})$/;

/** The credentials a URL carries: its user info and the values of query names that name a credential. */
function urlCredentials(text: string): string[] {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return [];
  }
  const out: string[] = [];
  // User info is a credential whether or not a password follows (`https://<token>@host`, review of #1564), kept as
  // written too when it does not decode (`%FF`) — never an exception that ends the turn.
  for (const part of [url.username, url.password]) {
    if (!part) continue;
    out.push(part);
    try {
      out.push(decodeURIComponent(part));
    } catch {
      // Not percent-decodable: the raw spelling is the value.
    }
  }
  for (const [name, value] of url.searchParams) {
    if (value && (CREDENTIAL_WORD.test(name) || CREDENTIAL_SHAPE.test(value))) out.push(value);
  }
  return out;
}

/** A long option (`--name`, `--name=…`): never taken for the value of the flag before it. */
const LONG_OPTION = /^--[A-Za-z0-9]/;

/** The arguments' credentials, and whether a flag that names one is there at all (its value whatever it is). */
function scanArguments(config: Readonly<Record<string, unknown>>): { values: string[]; credentialFlag: boolean } {
  const out: string[] = [];
  let credentialFlag = false;
  if (typeof config.url === 'string') out.push(...urlCredentials(config.url));
  const args = Array.isArray(config.args) ? config.args.filter((a): a is string => typeof a === 'string') : [];
  args.forEach((arg, i) => {
    const flag = /^--?([A-Za-z0-9][A-Za-z0-9_.-]*)(?:=(.*))?$/s.exec(arg);
    if (flag && CREDENTIAL_WORD.test(flag[1])) {
      // Review round 1 of #1564 (astra P1): the flag says it carries a credential — the server stays on the main side
      // whatever its value looks like. `--token=-abc`: the `-` is the value's own; a following argument is the value
      // unless it is the next long option.
      credentialFlag = true;
      const value = flag[2] ?? (LONG_OPTION.test(args[i + 1] ?? '') ? undefined : args[i + 1]);
      if (value !== undefined && value !== '') out.push(value);
      return;
    }
    // The argument itself and — a `name=value` or `--option=value` whose name says nothing (review of #1564) — its
    // value: a token shape, or a URL carrying user info or a credential query.
    const eq = arg.indexOf('=');
    for (const piece of eq > 0 ? [arg, arg.slice(eq + 1)] : [arg]) {
      if (CREDENTIAL_SHAPE.test(piece)) out.push(piece);
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(piece)) out.push(...urlCredentials(piece));
    }
  });
  return { values: [...new Set(out)], credentialFlag };
}

/**
 * #1552 — the credentials an MCP server's arguments or URL carry: a flag that names one and its value
 * (`--api-key x`, `--token=x`, `--token=-x`), a value shaped like a known token, a URL's user info or credential query
 * values (in its `url`, in an argument, or as the value of any `--option=value` / `name=value` argument). A server with
 * any of them — or with a flag that names a credential at all (`carriesArgumentCredentials`) — stays on the main side
 * (relayed) like one whose `env` or `headers` the main side fills, and the values join what the wire guard refuses in a
 * spawn frame (`relayedValues`).
 */
export function argumentCredentials(config: Readonly<Record<string, unknown>>): string[] {
  return scanArguments(config).values;
}

/** Whether the server's arguments or URL carry a credential: a credential's value, or a flag that names one. */
export function carriesArgumentCredentials(config: Readonly<Record<string, unknown>>): boolean {
  const scanned = scanArguments(config);
  return scanned.credentialFlag || scanned.values.length > 0;
}

/**
 * #1532 (R6, .prd/42 §2) — a node card's MCP config. soma-work's own stdio servers, every server whose `env` or
 * `headers` the main side fills (a token, a context) and (#1552) every server whose arguments or URL carry a credential
 * (`argumentCredentials`) stay on the main side: the node CLI gets
 * `soma-agent mcp-relay <relayId>` in their place, so nothing of theirs crosses the wire. In-process (SDK) servers stay
 * — their calls come back to the main side as control messages, and the node-turn port gates them. A server with
 * neither (an external server the node can start itself) goes to the node.
 *
 * Review round 4 of #1564 — the node's CLI starts every stdio server outside the sandbox: each one the node gets (an
 * external server, a relay) starts from `/` (`launchedFrom`), as on the main host, not from the card's folder the turn
 * writes. A stdio server that cannot be wrapped (`args` not a list of strings, a command that is not a string) does not
 * go at all ({@link NodeMcpServers.turnedOff}).
 */
export function splitNodeMcpServers(
  servers: Readonly<Record<string, unknown>>,
  newRelayId: () => string,
): NodeMcpServers {
  const out: Record<string, unknown> = {};
  const relays: NodeMcpRelay[] = [];
  const turnedOff: string[] = [];
  for (const [name, config] of Object.entries(servers)) {
    const fields = (typeof config === 'object' && config !== null ? config : {}) as Record<string, unknown>;
    if (fields.type === 'sdk') {
      out[name] = config;
      continue;
    }
    if (
      isInternalMcpServerName(name) ||
      hasEntries(fields.env) ||
      hasEntries(fields.headers) ||
      carriesArgumentCredentials(fields)
    ) {
      const relayId = newRelayId();
      relays.push({ relayId, server: name, config: fields });
      out[name] = launchFrom(MCP_LAUNCH_DIR, {
        type: 'stdio',
        command: NODE_MCP_RELAY_COMMAND,
        args: [NODE_MCP_RELAY_SUBCOMMAND, relayId],
      });
      continue;
    }
    const launched = launchedFrom(MCP_LAUNCH_DIR, config);
    if (launched === undefined) turnedOff.push(name);
    else out[name] = launched;
  }
  return { servers: out, relays, turnedOff };
}

/** True when the bot was mentioned inside an existing thread (not at the root). */
export function isMidThreadMention(ctx?: { mentionTs?: string; threadTs?: string } | null): boolean {
  return !!ctx?.mentionTs && ctx.mentionTs !== ctx.threadTs;
}

/**
 * A Slack turn with a thread to send into. slack-mcp goes on every such turn — the thread root (the first turn
 * of a session started by a channel message) included: its send_file / send_media / send_link are the only
 * uploads the dashboard records as session artifacts. (Before 2026-11-09 it was mid-thread only, so a first
 * turn's videos, audio and links went out by hand — a script with the bot token, YouTube — and never reached
 * 산출물.) The thread-awareness prompt stays mid-thread only (isMidThreadMention).
 */
function hasSlackThread(ctx?: { channel?: string; threadTs?: string } | null): boolean {
  return !!ctx?.channel && !!ctx.threadTs;
}

/**
 * Slack context for permission prompts
 */
export interface SlackContext {
  channel: string;
  threadTs?: string;
  mentionTs?: string;
  /** Original thread where the mention occurred (before bot-initiated thread migration) */
  sourceThreadTs?: string;
  /** Original channel where the mention occurred (before channel routing) */
  sourceChannel?: string;
  user: string;
  channelDescription?: string;
  /** Structured repo names parsed from channel description (e.g., ["2lab-ai/soma-work"]) */
  repos?: string[];
  /** Confluence wiki URL from channel description */
  confluenceUrl?: string;
  /** #1074 — the session's conversation: slack-mcp reads its artifact index to say an upload's version. */
  conversationId?: string;
  /**
   * #1533 (review R1 of #1553) — `user` did not say this turn (a host turn, a synthetic one, a send with no signed-in
   * actor — run as the card's owner): a node card's turn names no speaker, so it takes no owner's sandbox-off switch.
   */
  actorUnknown?: boolean;
  /**
   * `.prd/47` — the turn's audio clips sent to the model as audio (an audio model only, `src/audio-input.ts`): paths
   * and canonical types; the handler reads them into the opening message's `audio` blocks as the turn opens.
   */
  audioInput?: Array<{ path: string; mediaType: string; bytes: number }>;
}

/**
 * MCP configuration result
 */
export interface McpConfig {
  mcpServers?: Record<string, any>;
  allowedTools?: string[];
  /** Tools to completely remove from the model's context (e.g. native interactive tools in Slack) */
  disallowedTools?: string[];
  permissionPromptToolName?: string;
  permissionMode: 'default' | 'bypassPermissions';
  allowDangerouslySkipPermissions?: boolean;
  /**
   * Whether the SDK should auto-allow native/non-dangerous tools (true for both
   * `auto` and `bypass` modes). Derived as `somaPermissionMode !== 'legacy'`.
   * Kept for the allowedTools assembly + PreToolUse hook that gate on it.
   */
  userBypass: boolean;
  /**
   * The soma tri-state permission mode (`auto` | `bypass` | `legacy`) that the
   * PreToolUse policy hook evaluates. Distinct from the SDK `permissionMode`
   * above (`default` | `bypassPermissions`).
   */
  somaPermissionMode: PermissionMode;
}

/**
 * SSOT 2026-11-02 T2 — the AI's advice for one permission prompt of one turn:
 * the session (`scope`, the key the policy hook used), its user and directory,
 * and the call. Null when there is none. Wired by `ClaudeHandler` to the
 * guardian (`resolvePermissionAdvice`).
 */
export type PermissionAdvisor = (
  req: PermissionAdviceRequest & { scope: string; user: string; cwd?: string },
) => Promise<PermissionAdvice | null>;

/**
 * McpConfigBuilder assembles MCP server configuration
 * - Adds permission prompt server when needed
 * - Manages allowed tools list
 * - Handles bypass permission logic
 */
export class McpConfigBuilder {
  private logger = new Logger('McpConfigBuilder');
  private mcpManager: McpManager;
  /** Agent configs for agent MCP server (Trace: docs/current/plans/multi-agent/trace.md, S4) */
  private agentConfigs?: Record<string, any>;
  private serverCommandRegistry = new Map<InternalMcpServerName, InternalMcpServerCommand>();
  private permissionAdvisor?: PermissionAdvisor;

  constructor(mcpManager: McpManager) {
    this.mcpManager = mcpManager;
  }

  /**
   * Set agent configurations (called from index.ts after loading config).
   * Trace: docs/current/plans/multi-agent/trace.md, Scenario 4
   */
  setAgentConfigs(configs: Record<string, any>): void {
    this.agentConfigs = configs;
  }

  /** SSOT 2026-11-02 T2 — where every permission prompt gets the AI's advice (set once by ClaudeHandler). */
  setPermissionAdvisor(advisor: PermissionAdvisor): void {
    this.permissionAdvisor = advisor;
  }

  /**
   * Build MCP configuration for a query
   */
  async buildConfig(
    slackContext?: SlackContext,
    modelCommandContext?: ModelCommandContext,
    executionContext?: ExecutionContext,
  ): Promise<McpConfig> {
    // Whose turn this is (#597): the execution context when there is one (the
    // Slack turn's), else the Slack event user.
    const contextUser = executionContext?.userId ?? (slackContext?.user || undefined);
    // Resolve the permission mode (auto | bypass | legacy). With no user at all
    // there is nobody to vouch for the turn: fail closed (NO_CONTEXT_PERMISSION_MODE,
    // the SDK's own checks, no skip) — never the old "no Slack context → bypass".
    const somaPermissionMode: PermissionMode = executionContext
      ? executionContext.permissionMode
      : contextUser
        ? userSettingsStore.getUserPermissionMode(contextUser)
        : NO_CONTEXT_PERMISSION_MODE;

    // `legacy` → SDK prompts the user for every tool (the old accept/reject).
    // `auto` / `bypass` → the SDK runs without its own prompt; the unified
    // PreToolUse policy hook decides allow / deny / classify / pass per `somaPermissionMode`
    // (a `classify` the classifier escalates reaches the user as an SDK `ask`).
    // (`auto` still gets the permission-prompt server below — the classifier may
    // escalate a dangerous command to the Slack UI.)
    const userBypass = somaPermissionMode !== 'legacy';
    const config: McpConfig = userBypass
      ? {
          permissionMode: 'bypassPermissions',
          allowDangerouslySkipPermissions: true,
          userBypass,
          somaPermissionMode,
        }
      : { permissionMode: 'default', userBypass, somaPermissionMode };

    // Get base MCP server configuration
    const mcpServers = await this.mcpManager.getServerConfiguration();
    const internalServers: Record<string, any> = {};

    // Add agent MCP server when agents are configured (Trace: docs/current/plans/multi-agent/trace.md, S4)
    if (this.agentConfigs && Object.keys(this.agentConfigs).length > 0) {
      internalServers['agent'] = this.buildAgentServer();
    }

    if (slackContext) {
      internalServers['model-command'] = this.buildModelCommandServer(slackContext, modelCommandContext);
      // Tasks the agent hands the human (a short script + the machine it runs on), checked like the agent's
      // own Bash and shown in their own Slack card and dashboard section — never a question (ASK_USER_QUESTION).
      const { command, args } = this.getInternalServerCommand('user-action');
      internalServers['user-action'] = { command, args };
      // .prd/36 — lanes (deploy, QA, …) are lined up by keys in one ledger; this thread is the holder.
      internalServers['work-queue'] = this.buildWorkQueueServer(slackContext);
      // gh as the bot, outside the sandbox (a non-admin sandbox cannot run gh) — while the bot has a GitHub identity
      // to give it, or some server has an environment GitHub account (`account`, #1578). Allowed below for every user:
      // it is how a session reads and writes GitHub; the policy's step 4 holds the account calls.
      const devTools = this.buildDevToolsServer(slackContext);
      if (devTools) internalServers['dev-tools'] = devTools;
      // An environment's phone line (`call` · `calls`, .prd/44 §4, #1578 D3) — while some server has a `phone` section.
      // Allowed below for every user; the policy's step 4 holds the calls (an admin's, or the line's environment's).
      // Only with a Slack context: both tools refuse a session that has no requester.
      if (this.hasServerToolsPhone()) internalServers.phone = this.buildPhoneServer(slackContext);
    }

    // slack-mcp on every Slack turn with a thread (hasSlackThread): its file and link tools feed 산출물.
    if (hasSlackThread(slackContext)) {
      internalServers['slack-mcp'] = this.buildSlackMcpServer(slackContext!);
    }

    // Add cron MCP server for cron CRUD (Trace: docs/archive/features/cron-scheduler/trace.md, S2-S3)
    if (slackContext) {
      internalServers['cron'] = this.buildCronServer(slackContext);
    }

    // Conditionally add server-tools when config.json has server-tools section
    if (this.hasServerToolsConfig()) {
      internalServers['server-tools'] = this.buildServerToolsServer(slackContext);
    }

    // Add mcp-tool-permission server for permission request/check/revoke
    // Trace: docs/current/plans/mcp-tool-permission/trace.md, S4/S7/S8
    if (slackContext) {
      internalServers['mcp-tool-permission'] = this.buildMcpToolPermissionServer(slackContext);
    }

    // E4 ④a (.prd/19 D3) — the epic's host tools, on an epic's own turn only (never a
    // child's: depth 1). Allowed below, so a `legacy` turn (no prompt server) can use them.
    // Plan mode (SSOT 2026-11-02) — a session whose plan is not started plans: the `plan` server
    // instead, and no epic server — an epic makes no child before its owner starts its plan.
    if (attachesPlanServer(executionContext)) {
      internalServers[PLAN_SERVER] = buildPlanServer(executionContext);
    } else if (attachesEpicServer(executionContext)) {
      internalServers[EPIC_SERVER] = buildEpicServer(executionContext);
    }

    // Always add permission prompt server when in Slack context
    // Even bypass users need the MCP server for dangerous command approval via Slack UI
    if (slackContext) {
      internalServers['permission-prompt'] = this.buildPermissionServer(slackContext, executionContext)[
        'permission-prompt'
      ];
      config.permissionPromptToolName = 'mcp__permission-prompt__permission_prompt';

      this.logger.debug('Configured permission prompts for Slack integration', {
        channel: slackContext.channel,
        user: slackContext.user,
        hasThread: !!slackContext.threadTs,
        userBypass,
      });
    }

    const hasBaseServers = !!mcpServers && Object.keys(mcpServers).length > 0;
    const hasInternalServers = Object.keys(internalServers).length > 0;

    if (hasBaseServers || hasInternalServers) {
      config.mcpServers = {
        ...(mcpServers || {}),
        ...internalServers,
      };
    }

    // Restrict a configured `filesystem` MCP server to the user's /tmp/{slackId} directory
    if (contextUser && config.mcpServers?.filesystem) {
      const userId = contextUser;
      // Defense-in-depth: validate userId has no path traversal characters
      if (!isSafePathSegment(userId)) {
        this.logger.warn('slackContext.user contains path traversal characters, skipping filesystem restriction', {
          userId,
        });
      } else {
        const userTmpDir = normalizeTmpPath(path.join('/tmp', userId));
        // A copy per turn: the server entry is shared with the manager's config, and this turn's roots
        // (its user's, a task's folder) must not leak into the next turn's.
        const shared = config.mcpServers.filesystem as { args?: string[] };
        const fsConfig = { ...shared, ...(Array.isArray(shared.args) ? { args: [...shared.args] } : {}) };
        config.mcpServers.filesystem = fsConfig as typeof config.mcpServers.filesystem;
        if (Array.isArray(fsConfig.args)) {
          // Replace ALL /tmp-prefixed args (MCP filesystem accepts multiple dirs)
          let replaced = false;
          for (let i = 0; i < fsConfig.args.length; i++) {
            if (fsConfig.args[i].startsWith('/tmp') || fsConfig.args[i].startsWith('/private/tmp')) {
              fsConfig.args[i] = userTmpDir;
              replaced = true;
            }
          }
          if (!replaced) {
            fsConfig.args.push(userTmpDir);
          }
          this.logger.debug('Filesystem MCP restricted to user directory', {
            user: userId,
            userTmpDir,
          });
        }
      }
    }

    // Build allowed tools list. Always — it also carries native tools (Skill,
    // EnterPlanMode/ExitPlanMode, bypass allow-list), so it must not depend on
    // whether any MCP server happened to be registered (the retired `llm`
    // server used to make that condition unconditionally true).
    config.allowedTools = this.buildAllowedTools(slackContext, userBypass, contextUser, !!executionContext);
    if (internalServers[EPIC_SERVER]) config.allowedTools.push(`mcp__${EPIC_SERVER}`);
    if (internalServers[PLAN_SERVER]) config.allowedTools.push(`mcp__${PLAN_SERVER}`);
    if (internalServers['dev-tools']) config.allowedTools.push('mcp__dev-tools');
    if (internalServers.phone) config.allowedTools.push('mcp__phone');

    this.logger.debug('Added MCP configuration', {
      serverCount: Object.keys(config.mcpServers ?? {}).length,
      servers: Object.keys(config.mcpServers ?? {}),
      allowedTools: config.allowedTools,
      hasSlackContext: !!slackContext,
      userBypass,
      permissionMode: config.permissionMode,
    });

    // Disallow native interactive tools and SDK cron tools in Slack context
    // Interactive tools expect terminal input; cron tools conflict with soma's CronScheduler
    // Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 1
    if (slackContext || executionContext) {
      config.disallowedTools = [...NATIVE_INTERACTIVE_TOOLS, ...NATIVE_CRON_TOOLS];
    }

    if (slackContext && userBypass) {
      this.logger.debug('Bypass ON — dangerous Bash commands intercepted via PreToolUse hook', {
        user: slackContext.user,
      });
    }

    return config;
  }

  /**
   * Build the permission prompt as an in-process SDK MCP server.
   *
   * The handler remains owned by @soma/mcp-server-permission so the SDK and
   * stdio entrypoints share the same Slack approval semantics.
   */
  private buildPermissionServer(
    slackContext: SlackContext,
    executionContext?: ExecutionContext,
  ): Record<string, McpSdkServerConfigWithInstance> {
    // The advice is looked up under the key the policy hook left it at: the turn's session key.
    const advisor = this.permissionAdvisor;
    const scope = executionContext?.sessionKey;
    const user = executionContext?.userId ?? slackContext.user;
    const cwd = executionContext?.workingDirectory;
    const handler = createPermissionPromptHandler({
      slackToken: process.env.SLACK_BOT_TOKEN,
      slackContext: {
        channel: slackContext.channel,
        threadTs: slackContext.threadTs,
        user: slackContext.user,
      },
      ...(advisor && scope ? { resolveAdvice: (req) => advisor({ ...req, scope, user, cwd }) } : {}),
    });
    const permissionPrompt = tool(
      'permission_prompt',
      'Request user permission for tool execution via Slack button',
      {
        tool_name: z.string().describe('Name of the tool requesting permission'),
        input: z.record(z.string(), z.unknown()).describe('Input parameters for the tool'),
        channel: z.string().optional().describe('Slack channel ID'),
        thread_ts: z.string().optional().describe('Slack thread timestamp'),
        user: z.string().optional().describe('User ID requesting permission'),
      },
      async (args, extra) => {
        const context: PermissionRequestContext = {};
        if (typeof extra === 'object' && extra !== null && 'signal' in extra && extra.signal instanceof AbortSignal) {
          context.signal = extra.signal;
        }
        return await handler.handleTool('permission_prompt', args, context);
      },
    );

    return {
      'permission-prompt': createSdkMcpServer({
        name: 'permission-prompt',
        tools: [permissionPrompt],
      }),
    };
  }

  /**
   * Build model-command MCP server configuration
   */
  private buildModelCommandServer(
    slackContext: SlackContext,
    modelCommandContext?: ModelCommandContext,
  ): Record<string, any> {
    return this.modelCommandServerFor(
      modelCommandContext || {
        channel: slackContext.channel,
        threadTs: slackContext.threadTs,
        user: slackContext.user,
      },
    );
  }

  /**
   * The work-queue server (.prd/37 §3): it changes the shared ledger (`DATA_DIR/work-queues.sqlite3`) for this thread
   * and reads the lanes `config.json#workQueues` pins (a lane itself needs no configuration). The thread is set here,
   * in the parent — the model cannot line up (or end an entry) for another thread.
   */
  private buildWorkQueueServer(slackContext: SlackContext): Record<string, any> {
    const command = this.getInternalServerCommand('work-queue');
    return {
      command: command.command,
      args: command.args,
      env: {
        SOMA_WORK_QUEUE_CONTEXT: JSON.stringify({
          user: slackContext.user,
          channel: slackContext.channel,
          threadTs: slackContext.threadTs ?? '',
        }),
        SOMA_DATA_DIR: DATA_DIR,
        SOMA_CONFIG_FILE: CONFIG_FILE,
      },
    };
  }

  /**
   * The dev-tools server (`gh` as the bot, and an environment's GitHub account with `account`), or none when the bot
   * has no GitHub identity and no server has a `github` section. The bot path has one identity source: a bot-owned
   * config dir, named in its own `env` (spread over the agent environment it inherits, where the operator's claude.env
   * may set GITHUB_TOKEN, GH_TOKEN or GH_CONFIG_DIR to anyone's — so it reads none of those). The dir is the served App
   * dir when there is one (rewritten on every token refresh), else {@link devToolsGhDir}; without one the bot path
   * refuses ("no bot GitHub identity"). When some server has a `github` section (.prd/44 §1.5) the server is also told
   * what server-tools is told for the same section: the config file, the secret store it resolves that section's
   * `$secret`s from, the audit ledger and the requester. Only paths and ids go in the config: the SDK puts every
   * server config on the CLI's command line (`--mcp-config`).
   */
  private buildDevToolsServer(
    slackContext: SlackContext,
  ): { command: string; args: string[]; env: Record<string, string> } | undefined {
    const configDir = getAgentGhConfigDir() ?? this.devToolsGhDir();
    const accounts = this.hasServerToolsGithub();
    if (!configDir && !accounts) return undefined;
    const requester = sessionRequester(slackContext);
    const command = this.getInternalServerCommand('dev-tools');
    return {
      command: command.command,
      args: command.args,
      env: {
        ...(configDir ? { SOMA_DEV_TOOLS_GH_CONFIG_DIR: configDir } : {}),
        ...(accounts
          ? {
              SOMA_CONFIG_FILE: CONFIG_FILE,
              SOMA_SECRETS_DIR: SECRETS_DIR,
              SOMA_AUDIT_DIR: path.join(DATA_DIR, 'env-audit'),
              ...(requester ? { SOMA_REQUESTER: requester } : {}),
            }
          : {}),
      },
    };
  }

  /**
   * Without a served App dir (a PAT setup), the daemon's own GITHUB_TOKEN — this process's, which claude.env never
   * touches — written to a bot-owned `hosts.yml` under `DATA_DIR/dev-tools-gh`, rewritten only when it changed. No model
   * session reads it: DATA_DIR is closed to every sandbox (`denyRead`, docs/current/spec/07-permission-system.md) and
   * to the file tools. It is not served to agent shells: they keep what buildQueryEnv gives them. A write that fails
   * (a planted symlink, a malformed token) offers no bot gh this turn (dev-tools then starts only for `account`).
   */
  private devToolsGhDir(): string | undefined {
    const token = process.env.GITHUB_TOKEN;
    if (!token) return undefined;
    try {
      return writeGhHostsFile(path.join(DATA_DIR, 'dev-tools-gh'), token, { onlyIfChanged: true });
    } catch (error) {
      // The writer's messages name paths, never the token.
      this.logger.warn('dev-tools: could not write the bot gh config; gh as the bot is not offered this turn', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** The user-action server: stateless — it validates and inspects; the host stores and shows the record. */
  /** The model-command server process for `context` (a Slack thread's). */
  private modelCommandServerFor(context: ModelCommandContext): Record<string, any> {
    const command = this.getInternalServerCommand('model-command');
    return {
      command: command.command,
      args: command.args,
      env: {
        SOMA_COMMAND_CONTEXT: JSON.stringify(context),
        SOMA_DATA_DIR: DATA_DIR,
      },
    };
  }

  /**
   * Build cron MCP server configuration.
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenarios 2-3
   */
  private buildCronServer(slackContext: SlackContext): Record<string, any> {
    const command = this.getInternalServerCommand('cron');
    const context = {
      user: slackContext.user,
      channel: slackContext.channel,
      threadTs: slackContext.threadTs,
      // Trusted admin flag — computed here (parent process, ADMIN_USERS env),
      // so the model-facing cron MCP server can scope list/update/delete
      // without being forgeable from the model side.
      isAdmin: isAdminUser(slackContext.user),
    };

    return {
      command: command.command,
      args: command.args,
      env: {
        SOMA_CRON_CONTEXT: JSON.stringify(context),
        SOMA_DATA_DIR: DATA_DIR,
      },
    };
  }

  /**
   * Build slack-mcp server configuration (thread context + file upload)
   */
  private buildSlackMcpServer(slackContext: SlackContext): Record<string, any> {
    const command = this.getInternalServerCommand('slack-mcp');
    if (!slackContext.threadTs) {
      throw new Error('Cannot build slack-mcp server without threadTs');
    }

    // Pass both work thread (current) and source thread (original before migration).
    // The MCP server uses resolveThread() to let tools target either thread.
    const threadContext: Record<string, string> = {
      channel: slackContext.channel,
      threadTs: slackContext.threadTs,
      mentionTs: slackContext.mentionTs ?? '',
    };

    if (slackContext.sourceThreadTs) {
      threadContext.sourceThreadTs = slackContext.sourceThreadTs;
    }
    if (slackContext.sourceChannel) {
      threadContext.sourceChannel = slackContext.sourceChannel;
    }

    // #1074 — an upload's comment says its version: the session's artifact index (read only) and the
    // speaker's display language for that line.
    const artifactIndex = slackContext.conversationId
      ? getArtifactStore().indexFile(slackContext.conversationId)
      : null;
    // Thread files the model downloads go where only the speaker's sessions read them — a non-admin session reads
    // nothing outside its work area and its own part of the data directory (`src/sandbox/tenant-read-boundary.ts`).
    const uploads = userUploadsDir(DATA_DIR, slackContext.user);
    return {
      command: command.command,
      args: command.args,
      env: {
        SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN || '',
        SLACK_MCP_CONTEXT: JSON.stringify(threadContext),
        SOMA_DISPLAY_LANG: userSettingsStore.getUserDisplayLanguage(slackContext.user),
        ...(artifactIndex ? { SOMA_ARTIFACT_INDEX: artifactIndex } : {}),
        ...(uploads ? { SOMA_DOWNLOAD_DIR: path.join(uploads, 'thread-files') } : {}),
        // A sandboxed session — admin or not — uploads only from its own root and its uploads directory, as it reads
        // only there; one running without the sandbox (an admin who turned it off) may also send on what it downloaded.
        ...(uploads && !sandboxOffFor(slackContext.user) && isSafePathSegment(slackContext.user)
          ? { SOMA_UPLOAD_ROOTS: JSON.stringify([normalizeTmpPath(path.join('/tmp', slackContext.user)), uploads]) }
          : uploads
            ? { SOMA_UPLOAD_EXTRA_ROOTS: JSON.stringify([uploads]) }
            : {}),
      },
    };
  }

  /**
   * Build agent MCP server configuration.
   * Passes agent configs via env so the MCP server can validate agent names.
   * Trace: docs/current/plans/multi-agent/trace.md, Scenario 4
   */
  private buildAgentServer(): Record<string, any> {
    const command = this.getInternalServerCommand('agent');
    // Strip sensitive tokens — only pass metadata needed for MCP tool validation
    const safeConfigs: Record<string, any> = {};
    if (this.agentConfigs) {
      for (const [name, config] of Object.entries(this.agentConfigs)) {
        safeConfigs[name] = {
          promptDir: config.promptDir,
          persona: config.persona,
          description: config.description,
          model: config.model,
        };
      }
    }
    return {
      command: command.command,
      args: command.args,
      env: {
        SOMA_AGENT_CONFIGS: JSON.stringify(safeConfigs),
      },
    };
  }

  /**
   * Build the list of allowed tools.
   * Filters permission-gated MCP servers based on user's active grants.
   * Admin users bypass all permission checks.
   * Trace: docs/current/plans/mcp-tool-permission/trace.md, S2/S3/S5
   */
  private buildAllowedTools(
    slackContext: SlackContext | undefined,
    userBypass: boolean,
    contextUser: string | undefined,
    hasExecutionContext: boolean,
  ): string[] {
    const allowedTools = this.mcpManager.getDefaultAllowedTools();

    // Add Skill tool for local plugins
    allowedTools.push('Skill');

    // Allow agent tools when agents are configured
    if (this.agentConfigs && Object.keys(this.agentConfigs).length > 0) {
      allowedTools.push('mcp__agent');
    }

    if (slackContext) {
      allowedTools.push('mcp__model-command');
      allowedTools.push('mcp__user-action');
      allowedTools.push('mcp__work-queue');
    }

    // slack-mcp tools wherever the server is built (hasSlackThread)
    if (hasSlackThread(slackContext)) {
      allowedTools.push('mcp__slack-mcp');
    }

    // Always add permission prompt tool (even for bypass users, needed for dangerous commands)
    if (slackContext) {
      allowedTools.push('mcp__permission-prompt__permission_prompt');
    }

    // Allow cron MCP tools in Slack context
    if (slackContext) {
      allowedTools.push('mcp__cron');
    }

    // Allow mcp-tool-permission tools (always available in Slack context for requesting permissions)
    if (slackContext) {
      allowedTools.push('mcp__mcp-tool-permission');
    }

    // Generic per-tool permission gating for ALL MCP servers with a `permission` key in config.json.
    // Iterates every gated server (not just server-tools) and applies the same logic:
    //   admin → blanket allow | non-admin with grant → per-tool filter | no grant → blocked
    // Trace: docs/current/plans/mcp-tool-permission/trace.md, S2/S3/S5
    this.applyPermissionGating(allowedTools, contextUser);

    // Auto-approve plan mode tools (no terminal interaction needed)
    allowedTools.push('EnterPlanMode');
    allowedTools.push('ExitPlanMode');

    // Bypass-mode short-circuit for native non-Bash tools.
    //
    // PR #880 installs an explicit `'allow'` PreToolUse hook for these tools
    // when bypass=ON. That hook can silently lose its decision when the SDK's
    // hook-callback transport stream closes (cli.js:8643 `BY8.sendRequest`
    // throws on `inputClosed`; `createHookCallback` catches and returns `{}`;
    // merge then has no `permissionBehavior` to act on). The hook layer is
    // necessary for `'ask'` semantics (dangerous-rule escalation lives in
    // bypass-Bash-gate for Bash only), but the auto-allow path for the
    // non-Bash native tools must NOT depend on the hook transport.
    //
    // Adding these names to `allowedTools` makes the SDK short-circuit at
    // the `alwaysAllowRules` layer (cli.js:5172 `CkY` → `hkY` →
    // `behavior:"allow"`, evaluated before the prompt-tool wrapper at
    // cli.js:18223). PreToolUse deny hooks (sensitive-path, cross-user,
    // ssh-ban, abort-guard, mcp-grant, pr-issue) still run first; SDK
    // precedence keeps deny > allow, so adding the names here does not
    // weaken any existing block.
    //
    // `Bash` is intentionally excluded — its bypass-Bash-gate hook emits
    // `'ask'` for dangerous commands, which would be defeated by an
    // unconditional allowlist entry.
    if ((slackContext || hasExecutionContext) && userBypass) {
      allowedTools.push(...NATIVE_BYPASS_TOOLS);
    }

    return allowedTools;
  }

  /**
   * Apply per-tool permission gating for ALL MCP servers that have a `permission` key in config.json.
   * For each gated server:
   *  - Admin → blanket allow (mcp__{serverName}); no user at all → blocked (#597, fail closed)
   *  - Non-admin with matching grant → per-tool filtering based on level
   *  - Non-admin without grant → server entirely blocked
   */
  private applyPermissionGating(allowedTools: string[], userId: string | undefined): void {
    const toolPermConfig = this.loadToolPermissions();
    const gatedServers = getPermissionGatedServers(toolPermConfig);

    if (gatedServers.length === 0) {
      // No gated servers — allow server-tools blanket if config exists (backward compat)
      if (this.hasServerToolsConfig()) {
        allowedTools.push('mcp__server-tools');
      }
      return;
    }

    // Reload grants once before iterating servers (not per-server)
    if (userId && !isAdminUser(userId)) {
      mcpToolGrantStore.reload();
    }

    for (const serverName of gatedServers) {
      const serverPerms = toolPermConfig[serverName];
      const mcpPrefix = `mcp__${serverName}`;

      // Ensure this server's MCP config actually exists in the build
      // (server-tools has its own hasServerToolsConfig check; other servers checked via raw config)
      if (serverName === 'server-tools' && !this.hasServerToolsConfig()) continue;

      if (!userId) {
        // No user to check a grant for → blocked (#597: no context never means full access)
        continue;
      }
      if (isAdminUser(userId)) {
        // Admin → full access
        allowedTools.push(mcpPrefix);
        continue;
      }

      // Non-admin: check grants
      const hasWriteGrant = mcpToolGrantStore.hasActiveGrant(userId, serverName, 'write');
      const hasReadGrant = mcpToolGrantStore.hasActiveGrant(userId, serverName, 'read');
      const userLevel: PermissionLevel | null = hasWriteGrant ? 'write' : hasReadGrant ? 'read' : null;

      if (!userLevel) {
        this.logger.debug('Permission-gated server blocked — no active grant', {
          user: userId,
          server: serverName,
        });
        continue;
      }

      // Per-tool filtering: allow tools whose required level is satisfied by user's grant
      const allowedForServer: string[] = [];
      for (const [toolName, requiredLevel] of Object.entries(serverPerms)) {
        if (levelSatisfies(userLevel, requiredLevel)) {
          const fullToolName = `${mcpPrefix}__${toolName}`;
          allowedTools.push(fullToolName);
          allowedForServer.push(fullToolName);
        }
      }

      this.logger.debug('Permission-gated server per-tool filtering applied', {
        user: userId,
        server: serverName,
        userLevel,
        allowed: allowedForServer,
      });
    }
  }

  /**
   * Load tool permission config from config.json (cached per build).
   */
  private toolPermConfigCache: McpToolPermissionConfig | null = null;
  /** `config.json`'s mtime and size when the caches below were filled (secret-access WU3). */
  private configStamp = '';

  /**
   * Drop the config caches when `config.json` changed since they were filled: the dashboard's 서버 도구 tab edits
   * the tool levels while this builder (one per ClaudeHandler) lives on.
   */
  private refreshConfigCaches(): void {
    let stamp = '';
    try {
      const stat = CONFIG_FILE ? fs.statSync(CONFIG_FILE) : undefined;
      stamp = stat ? `${stat.mtimeMs}:${stat.size}` : '';
    } catch {
      stamp = '';
    }
    if (stamp === this.configStamp) return;
    this.configStamp = stamp;
    this.toolPermConfigCache = null;
    this.rawConfigCache = undefined;
  }

  private loadToolPermissions(): McpToolPermissionConfig {
    this.refreshConfigCaches();
    if (!this.toolPermConfigCache) {
      this.toolPermConfigCache = CONFIG_FILE ? loadMcpToolPermissions(CONFIG_FILE) : {};
    }
    return this.toolPermConfigCache;
  }

  /**
   * Check if config.json has a server-tools section with at least one server.
   * The "permission" key is reserved for tool-level permission config — not counted as a server.
   * Uses cached raw config to avoid redundant file reads (Fix Issue 6).
   */
  private rawConfigCache: Record<string, any> | null | undefined = undefined;
  private getRawConfig(): Record<string, any> | null {
    this.refreshConfigCaches();
    if (this.rawConfigCache === undefined) {
      if (!CONFIG_FILE) {
        this.rawConfigCache = null;
        return null;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        // Substitute ${VAR} placeholders so server-tools entries (DB
        // credentials etc.) honor the same env-var contract documented
        // for mcpServers headers. Missing-var warnings are deduped at
        // the module level — already emitted by loadConfig at
        // boot, so we silence them here to avoid double-logs.
        this.rawConfigCache = substituteEnvVars(parsed).value;
      } catch {
        this.rawConfigCache = null;
      }
    }
    return this.rawConfigCache ?? null;
  }

  private hasServerToolsConfig(): boolean {
    const raw = this.getRawConfig();
    if (!raw) return false;
    const serverTools = raw['server-tools'];
    if (!serverTools || typeof serverTools !== 'object') return false;
    const serverKeys = Object.keys(serverTools).filter((k) => k !== 'permission');
    return serverKeys.length > 0;
  }

  /**
   * Whether some server-tools server has a `github` section (an object; `permission` is not a server) — an
   * environment's GitHub account the dev-tools `gh` tool may act as with `account`.
   */
  private hasServerToolsGithub(): boolean {
    const serverTools = this.getRawConfig()?.['server-tools'];
    if (!serverTools || typeof serverTools !== 'object' || Array.isArray(serverTools)) return false;
    return Object.entries(serverTools as Record<string, unknown>).some(([name, entry]) => {
      if (name === 'permission' || !entry || typeof entry !== 'object') return false;
      const github = (entry as { github?: unknown }).github;
      return !!github && typeof github === 'object' && !Array.isArray(github);
    });
  }

  /** Whether some server-tools server has a `phone` section (an object; `permission` is not a server). */
  private hasServerToolsPhone(): boolean {
    const serverTools = this.getRawConfig()?.['server-tools'];
    if (!serverTools || typeof serverTools !== 'object' || Array.isArray(serverTools)) return false;
    return Object.entries(serverTools as Record<string, unknown>).some(([name, entry]) => {
      if (name === 'permission' || !entry || typeof entry !== 'object') return false;
      const phone = (entry as { phone?: unknown }).phone;
      return !!phone && typeof phone === 'object' && !Array.isArray(phone);
    });
  }

  /**
   * The phone server (`call` · `calls` on an environment's line, .prd/44 §4, #1578 D3). Told what server-tools was told
   * for the line: the config file (the `phone` sections), the audit ledger, the line's request and call files, where a
   * call's card goes and for whom the session runs. Never the secret store: the line's key is the daemon's. Only paths
   * and ids go in the config: the SDK puts every server config on the CLI's command line (`--mcp-config`).
   */
  private buildPhoneServer(slackContext: SlackContext): {
    command: string;
    args: string[];
    env: Record<string, string>;
  } {
    const command = this.getInternalServerCommand('phone');
    const requester = sessionRequester(slackContext);
    return {
      command: command.command,
      args: command.args,
      env: {
        SOMA_CONFIG_FILE: CONFIG_FILE,
        // A call is audited before and after (.prd/30 D9), in the ledger server-tools writes. Under DATA_DIR, which
        // no model session writes.
        SOMA_AUDIT_DIR: path.join(DATA_DIR, 'env-audit'),
        // The line's request and call files (.prd/31-phone-calls-architecture.md §4.2) — the daemon holds the line;
        // `call` hands it a request here. Under DATA_DIR, which no model session writes.
        SOMA_PHONE_DIR: path.join(DATA_DIR, 'phone'),
        // Where a call's card goes: this session's thread and conversation.
        SOMA_PHONE_CONTEXT: JSON.stringify({
          channel: slackContext.channel,
          ...(slackContext.threadTs ? { threadTs: slackContext.threadTs } : {}),
          ...(slackContext.conversationId ? { conversationId: slackContext.conversationId } : {}),
        }),
        ...(requester ? { SOMA_REQUESTER: requester } : {}),
      },
    };
  }

  /**
   * Build server-tools MCP server configuration
   */
  private buildServerToolsServer(slackContext?: SlackContext): Record<string, any> {
    const command = this.getInternalServerCommand('server-tools');
    const requester = sessionRequester(slackContext);
    return {
      command: command.command,
      args: command.args,
      env: {
        SOMA_CONFIG_FILE: CONFIG_FILE,
        // The secret store its `{"$secret": name}` references resolve from (.prd/25 §2). The server
        // runs outside every model sandbox; the models are denied this directory.
        SOMA_SECRETS_DIR: SECRETS_DIR,
        // Where an environment user's writes (gh_pr approve/merge) are audited (env-access WU3, #1211). Under
        // DATA_DIR, which no model session writes.
        SOMA_AUDIT_DIR: path.join(DATA_DIR, 'env-audit'),
        ...(requester ? { SOMA_REQUESTER: requester } : {}),
        // Its host commands run outside every sandbox: a host key held only by the agent reaches them here, since
        // the agent's own environment (which this server inherits) no longer carries the agent socket.
        ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
      },
    };
  }

  /**
   * Build mcp-tool-permission MCP server configuration.
   * Provides tools for requesting, checking, and revoking MCP tool permissions.
   * Trace: docs/current/plans/mcp-tool-permission/trace.md, S4/S7/S8
   */
  private buildMcpToolPermissionServer(slackContext: SlackContext): Record<string, any> {
    const command = this.getInternalServerCommand('mcp-tool-permission');
    return {
      command: command.command,
      args: command.args,
      env: {
        SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN || '',
        SLACK_CONTEXT: JSON.stringify(slackContext),
        SOMA_CONFIG_FILE: CONFIG_FILE,
        // One grants file: the child resolves DATA_DIR from SOMA_DATA_DIR, like cron and model-command.
        SOMA_DATA_DIR: DATA_DIR,
        // Who may grant: the agent's environment, which the server inherits, carries none of the bot's own.
        ADMIN_USERS: [...getAdminUsers()].join(','),
      },
    };
  }

  private getInternalServerCommand(serverName: InternalMcpServerName): InternalMcpServerCommand {
    const cached = this.serverCommandRegistry.get(serverName);
    if (cached) return cached;

    const command = resolveInternalMcpServerCommand(serverName);
    this.serverCommandRegistry.set(serverName, command);
    return command;
  }
}
