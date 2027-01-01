import { WebClient } from '@slack/web-api';
import { SLACK_CLIENT_OPTIONS } from '@soma/common/slack-client-options';
import type { ToolDefinition, ToolResult } from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import { overridableMatchedRuleIds, overridableRulesByIds } from '@soma/process-shared/permission/dangerous-rules.js';
import {
  PERMISSION_PROMPT_KIND,
  type PendingApproval,
  type PermissionAdvice,
  type PermissionResponse,
  sharedStore,
} from '@soma/process-shared/permission/shared-store.js';
import { SlackPermissionMessenger } from '@soma/process-shared/permission/slack-messenger.js';
import { StderrLogger } from '@soma/process-shared/stderr-logger.js';

interface PermissionRequest {
  tool_name: string;
  input: any;
  /** The call's id, sent by the CLI. */
  tool_use_id?: string;
  channel?: string;
  thread_ts?: string;
  user?: string;
}

export interface PermissionSlackContext {
  channel: string;
  threadTs?: string;
  user: string;
}

/** The call a prompt is for. */
export interface PermissionPromptRequest {
  toolName: string;
  input: unknown;
  toolUseId?: string;
  /** Overridable dangerous-rule ids the call matched (Bash only). */
  ruleIds: string[];
  /** The turn's abort: stops the settler (and its guardian call) when the turn stops. */
  signal?: AbortSignal;
}

/**
 * What becomes of a prompt, decided by the host's policy (`settlePermissionPrompt`, src/agent-runtime/policy) — this
 * server only carries it out: `allow` runs the call with no card (bypass mode, a call the AI judged safe in auto mode);
 * `ask` puts it to the person with the AI's advice (SSOT 2026-11-02 T2: it colours the card, and a `deny` makes the
 * answer path ask twice), or with none.
 */
export type PermissionPromptSettler = (
  req: PermissionPromptRequest,
) => Promise<{ decision: 'allow' } | { decision: 'ask'; advice?: PermissionAdvice | null }>;

export interface PermissionMCPServerOptions {
  slackToken?: string;
  slackContext: PermissionSlackContext;
  /** No settler → every prompt goes to the person, saying the AI gave no advice. */
  settle?: PermissionPromptSettler;
}

export interface PermissionRequestContext {
  signal?: AbortSignal;
}

class PermissionMCPServer extends BaseMcpServer {
  private slack: WebClient;
  private messenger: SlackPermissionMessenger;
  private slackContext: PermissionSlackContext;
  private settle?: PermissionPromptSettler;
  /** A prompt that failed is the bot's own failure (its Slack call, its store): said in full. */
  private readonly log = new StderrLogger('permission-prompt');

  constructor(options: PermissionMCPServerOptions) {
    super('permission-prompt');
    this.slack = new WebClient(options.slackToken, SLACK_CLIENT_OPTIONS);
    this.messenger = new SlackPermissionMessenger(this.slack);
    this.slackContext = options.slackContext;
    this.settle = options.settle;
  }

  defineTools(): ToolDefinition[] {
    return [
      {
        name: 'permission_prompt',
        description: 'Request user permission for tool execution via Slack button',
        inputSchema: {
          type: 'object',
          properties: {
            tool_name: {
              type: 'string',
              description: 'Name of the tool requesting permission',
            },
            input: {
              type: 'object',
              description: 'Input parameters for the tool',
            },
            tool_use_id: { type: 'string', description: 'Id of the tool call' },
            channel: { type: 'string', description: 'Slack channel ID' },
            thread_ts: {
              type: 'string',
              description: 'Slack thread timestamp',
            },
            user: {
              type: 'string',
              description: 'User ID requesting permission',
            },
          },
          required: ['tool_name', 'input'],
        },
      },
    ];
  }

  async handleTool(
    name: string,
    args: Record<string, unknown>,
    context: PermissionRequestContext = {},
  ): Promise<ToolResult> {
    if (name === 'permission_prompt') {
      return await this.handlePermissionPrompt(args as unknown as PermissionRequest, context);
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  private async handlePermissionPrompt(
    params: PermissionRequest,
    context: PermissionRequestContext,
  ): Promise<ToolResult> {
    const { tool_name, input } = params;

    // The names of what was passed, never the values: this is the bot's log.
    this.log.debug('Received permission prompt request', { tool_name, input: Object.keys(input ?? {}) });

    const { channel, threadTs: thread_ts, user } = this.slackContext;

    const approvalId = `approval_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Re-derive which overridable dangerous rules this Bash command matched, so
    // the Slack prompt can offer a "disable rule for this session" button and the
    // action handler knows which rule id(s) to silence on the session. For
    // non-Bash tools (or Bash commands that don't match any rule) this stays
    // empty and no extra button is rendered.
    const ruleIds = this.deriveRuleIds(tool_name, input);
    // overridableRulesByIds (subset semantics) instead of full-catalog rulesByIds:
    // even if a stale lockdown id reaches this server via a pending approval
    // payload, the Slack UI must not render it as silencable. See
    // @soma/process-shared/permission/dangerous-rules.ts for the lockdown isolation invariant.
    const overridableRules = overridableRulesByIds(ruleIds);

    // Settled before the prompt exists: a call that runs without the person leaves no record and no card, and the
    // record (the dashboard's copy) and the card of one that does not carry the same advice (SSOT 2026-11-02 T2).
    const settled = await this.settled({
      toolName: tool_name,
      input,
      ruleIds,
      ...(params.tool_use_id ? { toolUseId: params.tool_use_id } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
    });
    // The turn may have stopped while the guardian thought: raise no prompt nobody waits for.
    if (context.signal?.aborted) throw new Error('Permission request aborted before it was raised');
    if (settled.decision === 'allow') {
      const response: PermissionResponse = { behavior: 'allow', message: 'Allowed by the permission policy' };
      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    }
    const advice = settled.advice ?? null;
    const blocks = this.messenger.buildRequestBlocks(tool_name, input, approvalId, user, overridableRules, advice);
    let permissionMessage: { ts?: string; channel?: string } | undefined;

    try {
      // Persist BEFORE posting: the action handler stores a click only when
      // this record exists and the clicker is its requester, so a prompt that
      // is visible before the record is written would reject a fast click
      // (and the request would then time out to deny).
      // `kind` marks this as a permission prompt: the Slack buttons and the
      // dashboard answer only marked records (the pending directory also
      // holds mcp-tool-permission's admin-approved grant requests).
      const pendingApproval: PendingApproval = {
        kind: PERMISSION_PROMPT_KIND,
        tool_name,
        input,
        channel,
        thread_ts,
        user,
        created_at: Date.now(),
        posted: false,
        expires_at: Date.now() + 5 * 60 * 1000,
        rule_ids: ruleIds.length > 0 ? ruleIds : undefined,
        ...(advice ? { advice } : {}),
      };

      await sharedStore.storePendingApproval(approvalId, pendingApproval);

      permissionMessage = await this.messenger.sendPermissionRequest(
        { channel, threadTs: thread_ts, user },
        blocks,
        tool_name,
        advice,
      );
      // From here on an answer given for the person is taken: until now a card that fails to come up ended it.
      await sharedStore.storePendingApproval(approvalId, { ...pendingApproval, posted: true });

      const response = await this.waitForApproval(approvalId, context.signal);

      await this.deletePermissionMessage(permissionMessage);

      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    } catch (error) {
      await sharedStore.cleanup(approvalId);
      await this.deletePermissionMessage(permissionMessage);

      if (context.signal?.aborted) {
        throw error;
      }

      this.log.error('Error handling permission prompt:', error);

      const response: PermissionResponse = {
        behavior: 'deny',
        message: 'Error occurred while requesting permission',
      };

      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    }
  }

  /** What the policy says of this prompt — a settler that fails neither answers for the person nor holds it back. */
  private async settled(req: PermissionPromptRequest): ReturnType<PermissionPromptSettler> {
    if (!this.settle) return { decision: 'ask' };
    try {
      return await this.settle(req);
    } catch (error) {
      this.log.warn('Settling the permission prompt failed; the person is asked, without advice', error);
      return { decision: 'ask' };
    }
  }

  private async waitForApproval(approvalId: string, signal?: AbortSignal): Promise<PermissionResponse> {
    this.log.debug('Waiting for approval using shared store', {
      approvalId,
    });
    return await sharedStore.waitForPermissionResponse(approvalId, 5 * 60 * 1000, signal);
  }

  private async deletePermissionMessage(message?: { ts?: string; channel?: string }): Promise<void> {
    if (!message?.ts || !message.channel) return;
    try {
      await this.slack.chat.delete({
        channel: message.channel,
        ts: message.ts,
      });
    } catch (deleteError) {
      this.log.warn('Failed to delete permission message:', deleteError);
    }
  }

  /**
   * For Bash tool calls, re-derive which overridable dangerous-rules this
   * command matched. Non-Bash tools always return []. Used to render the
   * "Approve & disable rule for this session" button and to persist the
   * matched rule ids on the pending approval so the Slack action handler
   * can silence them on the session.
   */
  private deriveRuleIds(toolName: string, input: any): string[] {
    if (toolName !== 'Bash') return [];
    const command = typeof input?.command === 'string' ? input.command : '';
    return command ? overridableMatchedRuleIds(command) : [];
  }
}

export interface PermissionPromptHandler {
  handleTool(name: string, args: Record<string, unknown>, context?: PermissionRequestContext): Promise<ToolResult>;
}

export function createPermissionPromptHandler(options: PermissionMCPServerOptions): PermissionPromptHandler {
  return new PermissionMCPServer(options);
}
