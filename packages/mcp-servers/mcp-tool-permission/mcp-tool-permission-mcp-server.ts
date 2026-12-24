/**
 * MCP Tool Permission Server — Request, check, and revoke MCP tool access grants.
 *
 * Provides three tools:
 * - request_permission: Request time-limited access to a permission-gated MCP server
 * - check_permission: Check current grant status
 * - revoke_permission: Admin-only, revoke a user's grant
 *
 * Trace: docs/mcp-tool-permission/trace.md, S4/S7/S8
 */

import { WebClient } from '@slack/web-api';
import { SLACK_CLIENT_OPTIONS } from '@soma/common/slack-client-options';
import type {
  McpServerEnv,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import {
  MAX_GRANT_DURATION_MS,
  McpToolGrantStore,
  type PermissionLevel,
  parseDuration,
} from '@soma/process-shared/permission/mcp-tool-grant-store.js';
import {
  loadMcpToolPermissions,
  type McpToolPermissionConfig,
} from '@soma/process-shared/permission/mcp-tool-permission-config.js';
import {
  MCP_GRANT_KIND,
  type PendingApproval,
  type PermissionResponse,
  sharedStore,
} from '@soma/process-shared/permission/shared-store.js';
import { closePrompts } from './close-prompts.js';

interface SlackContext {
  channel: string;
  threadTs?: string;
  user: string;
}

export class McpToolPermissionMcpServer extends BaseMcpServer {
  private slack: WebClient;
  private slackContext: SlackContext;
  private grantStore: McpToolGrantStore;
  private permConfig: McpToolPermissionConfig;
  /** Who may grant, as the bot said it for this turn (`ADMIN_USERS`, comma-separated Slack user IDs). */
  private readonly admins: ReadonlySet<string>;

  constructor(env: McpServerEnv) {
    super('mcp-tool-permission', env);
    if (!this.env.SOMA_DATA_DIR) throw new Error('SOMA_DATA_DIR is required: the grants file lies there');
    this.slack = new WebClient(this.env.SLACK_BOT_TOKEN, SLACK_CLIENT_OPTIONS);
    this.slackContext = JSON.parse(this.env.SLACK_CONTEXT || '{}');
    this.admins = new Set(
      (this.env.ADMIN_USERS || '')
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    );
    this.grantStore = new McpToolGrantStore(this.env.SOMA_DATA_DIR);
    this.permConfig = loadMcpToolPermissions(this.env.SOMA_CONFIG_FILE || '');
  }

  defineTools(): ToolDefinition[] {
    return [
      {
        name: 'request_permission',
        description:
          'Request time-limited access to a permission-gated MCP server. ' +
          'An admin must approve the request via Slack. ' +
          'Duration format: "24h" (hours), "7d" (days), "4w" (weeks).',
        inputSchema: {
          type: 'object',
          properties: {
            server: {
              type: 'string',
              description: 'MCP server name (e.g., "server-tools")',
            },
            level: {
              type: 'string',
              enum: ['read', 'write'],
              description: 'Permission level to request',
            },
            duration: {
              type: 'string',
              description: 'Duration of access (e.g., "24h", "7d", "4w")',
            },
          },
          required: ['server', 'level', 'duration'],
        },
      },
      {
        name: 'check_permission',
        description: 'Check current permission grants for the requesting user. ' + 'Optionally filter by server name.',
        inputSchema: {
          type: 'object',
          properties: {
            server: {
              type: 'string',
              description: 'Optional: filter to a specific MCP server',
            },
          },
          required: [],
        },
      },
      {
        name: 'revoke_permission',
        description: "Admin-only: Revoke a user's permission grant.",
        inputSchema: {
          type: 'object',
          properties: {
            user: {
              type: 'string',
              description: 'Slack user ID whose grant to revoke',
            },
            server: {
              type: 'string',
              description: 'MCP server name',
            },
            level: {
              type: 'string',
              enum: ['read', 'write', 'all'],
              description: 'Permission level to revoke (default: "all")',
            },
          },
          required: ['user', 'server'],
        },
      },
    ];
  }

  async handleTool(name: string, args: Record<string, unknown>, { signal }: ToolCallContext): Promise<ToolResult> {
    switch (name) {
      case 'request_permission':
        return await this.handleRequestPermission(args, signal);
      case 'check_permission':
        return await this.handleCheckPermission(args);
      case 'revoke_permission':
        return await this.handleRevokePermission(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async handleRequestPermission(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const server = args.server as string;
    const level = args.level as PermissionLevel;
    const duration = args.duration as string;
    const userId = this.slackContext.user;

    // Validate: admin doesn't need to request
    if (this.admins.has(userId)) {
      return this.textResult(
        JSON.stringify({
          status: 'unnecessary',
          message: 'Admin users have all permissions. No request needed.',
        }),
      );
    }

    // Validate: server must have permission config
    if (!this.permConfig[server]) {
      throw new Error(`Unknown or unrestricted MCP server: ${server}. No permission config found.`);
    }

    // Validate: level
    if (level !== 'read' && level !== 'write') {
      throw new Error('Invalid level. Must be "read" or "write".');
    }

    // Validate: duration
    const durationMs = parseDuration(duration);
    if (durationMs === null) {
      throw new Error('Invalid duration format. Use format: 24h, 7d, 4w');
    }

    // Cap at max duration (4 weeks)
    if (durationMs > MAX_GRANT_DURATION_MS) {
      throw new Error(`Duration exceeds maximum (4 weeks). Use 4w or less.`);
    }

    const estimatedExpiry = new Date(Date.now() + durationMs).toISOString();
    const requestId = `grant_req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Send approval request to admins
    const approvalText =
      `🔐 *MCP Tool Permission Request*\n` +
      `• *User*: <@${userId}>\n` +
      `• *Server*: \`${server}\`\n` +
      `• *Level*: \`${level}\`\n` +
      `• *Duration*: ${duration}\n` +
      `• *Est. Expiry*: ${estimatedExpiry}`;

    // Button payload carries `duration` (not precomputed expiresAt) so the action handler
    // recomputes expiresAt at approval time. Prevents timing drift and payload tampering.
    // (Fix Issue 5)
    const blocks = [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: approvalText },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: '✅ Approve' },
            style: 'primary',
            action_id: `mcp_tool_perm_approve_${requestId}`,
            value: JSON.stringify({ requestId, userId, server, level, duration }),
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: '❌ Deny' },
            style: 'danger',
            action_id: `mcp_tool_perm_deny_${requestId}`,
            value: JSON.stringify({ requestId, userId, server, level }),
          },
        ],
      },
    ];

    // Store pending request
    const pending: PendingApproval = {
      kind: MCP_GRANT_KIND,
      // Which instance asked: co-hosted instances share this store (os.tmpdir()).
      ...(this.env.SOMA_DATA_DIR ? { owner: this.env.SOMA_DATA_DIR } : {}),
      tool_name: 'request_permission',
      input: { server, level, duration, estimatedExpiry },
      channel: this.slackContext.channel,
      thread_ts: this.slackContext.threadTs,
      user: userId,
      created_at: Date.now(),
      expires_at: Date.now() + 5 * 60 * 1000,
    };
    await sharedStore.storePendingApproval(requestId, pending);

    // DM each admin — track delivery count to fail fast if none reached
    let deliveredCount = 0;
    const prompts: Array<{ channel: string; ts: string }> = [];
    for (const adminId of this.admins) {
      try {
        const posted = await this.slack.chat.postMessage({
          channel: adminId,
          text: `Permission request from <@${userId}> for ${server} (${level})`,
          blocks,
        });
        deliveredCount++;
        if (typeof posted?.channel === 'string' && typeof posted?.ts === 'string') {
          prompts.push({ channel: posted.channel, ts: posted.ts });
        }
      } catch (error) {
        this.logger.warn('Failed to DM admin for permission request', { adminId, error });
      }
    }
    // Where every admin's copy landed: an answer from any surface (a Slack
    // button, the dashboard) rewrites all of them.
    if (prompts.length > 0) {
      try {
        await sharedStore.storePendingApproval(requestId, { ...pending, prompts });
      } catch (error) {
        this.logger.warn('Failed to record admin prompt locations', { requestId, error });
      }
    }

    if (deliveredCount === 0) {
      // Nobody was asked: the request must not linger in the store (the dashboard would list it).
      await sharedStore.deletePendingApproval(requestId).catch(() => {});
      throw new Error(
        'Could not deliver permission request to any admin. ' +
          'Please contact an admin directly or check the Slack bot configuration.',
      );
    }

    // Also post in thread if available
    if (this.slackContext.channel && this.slackContext.threadTs) {
      try {
        await this.slack.chat.postMessage({
          channel: this.slackContext.channel,
          thread_ts: this.slackContext.threadTs,
          text: `⏳ Permission request sent to admins: \`${server}\` (${level}, ${duration})`,
        });
      } catch (error) {
        this.logger.debug('Failed to post thread notification for permission request', { error });
      }
    }

    // Wait for admin response. A cancelled call or an ended turn stops the wait, not the request: an admin may still
    // answer it, and the answering side writes the grant.
    const response = await sharedStore.waitForPermissionResponse(requestId, 5 * 60 * 1000, signal, {
      keepPending: true,
    });
    // Every admin copy ends without buttons, whoever answered (or nobody, on a timeout). Not awaited:
    // the result does not wait on Slack.
    closePrompts(this.slack, prompts, response, (error) =>
      this.logger.warn('Failed to close an admin prompt', { requestId, error }),
    ).catch((error: unknown) => this.logger.warn('Failed to close the admin prompts', { requestId, error }));

    if (response.behavior === 'allow') {
      // The answering side (a Slack click, the dashboard) wrote the grant: it is the only writer, so a revoke that
      // lands after the answer is never undone by a second write from here.
      const grantInfo = response.updatedInput || { expiresAt: estimatedExpiry, grantedBy: 'admin' };
      return this.textResult(
        JSON.stringify({
          status: 'approved',
          server,
          level,
          expiresAt: grantInfo.expiresAt || estimatedExpiry,
          grantedBy: grantInfo.grantedBy || 'admin',
        }),
      );
    }

    return this.textResult(
      JSON.stringify({
        status: 'denied',
        message: response.message || 'Permission request denied by admin',
      }),
    );
  }

  private async handleCheckPermission(args: Record<string, unknown>): Promise<ToolResult> {
    const server = args.server as string | undefined;
    const userId = this.slackContext.user;

    // Others write grants too: read the file as it is now, not the map loaded at start.
    this.grantStore.reload();
    const allGrants = this.grantStore.getGrants(userId);
    const now = Date.now();

    // Build status for each grant
    const grantsStatus: Record<string, any> = {};
    if (allGrants) {
      for (const [serverName, serverGrants] of Object.entries(allGrants)) {
        if (server && serverName !== server) continue;

        const status: Record<string, any> = {};
        for (const [lvl, grant] of Object.entries(serverGrants)) {
          if (!grant) continue;
          status[lvl] = {
            status: new Date(grant.expiresAt).getTime() > now ? 'active' : 'expired',
            expiresAt: grant.expiresAt,
            grantedBy: grant.grantedBy,
            grantedAt: grant.grantedAt,
          };
        }
        if (Object.keys(status).length > 0) {
          grantsStatus[serverName] = status;
        }
      }
    }

    return this.textResult(
      JSON.stringify({
        userId,
        isAdmin: this.admins.has(userId),
        grants: grantsStatus,
        toolPermissions: server ? { [server]: this.permConfig[server] } : this.permConfig,
      }),
    );
  }

  private async handleRevokePermission(args: Record<string, unknown>): Promise<ToolResult> {
    const targetUser = args.user as string;
    const server = args.server as string;
    const level = (args.level as string) || 'all';
    const callerId = this.slackContext.user;

    // Only admins can revoke
    if (!this.admins.has(callerId)) {
      throw new Error('Only admin users can revoke permissions.');
    }

    this.grantStore.revokeGrant(targetUser, server, level as PermissionLevel | 'all');

    return this.textResult(
      JSON.stringify({
        status: 'revoked',
        user: targetUser,
        server,
        level,
      }),
    );
  }

  private textResult(text: string): ToolResult {
    return { content: [{ type: 'text', text }] };
  }
}
