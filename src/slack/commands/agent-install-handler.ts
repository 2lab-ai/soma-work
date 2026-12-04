/**
 * `agent install` (#1529, .prd/42 §6): register your own Mac or Linux machine as a remote execution node (#1610). In a
 * DM or a thread, the person who typed it gets one line to paste in a terminal on that machine —
 *
 *   curl -fsSL <publicUrl>/agent/install.sh | SOMA_AGENT_TOKEN='<registration token>' bash
 *
 * — the token in bash's environment, not on a command line (review R1 of #1616): every user of a shared machine reads
 * process arguments in `ps`, and one could register first while the installer waits on brew, apt or sudo.
 *
 * — with a token bound to them (the node it registers is theirs, whoever runs the line), good for one hour and one
 * registration. The line goes only to the asker where Slack allows it (ephemeral in a channel thread; the DM is theirs).
 *
 * Exists only while `remoteNodes.registration` is on: off, `canHandle` is false and the words are not a command.
 * The token store is loaded lazily, on the first use, so a host with the switch off never loads the remote-node code.
 */
import { Logger } from '../../logger';
import { getRemoteNodesConfig, isNodeRegistrationOn } from '../../remote-nodes-config';
import type { CommandContext, CommandHandler, CommandResult } from './types';

const logger = new Logger('AgentInstallHandler');

const GRAMMAR = /^\/?agent\s+install$/i;

/** The part of the remote-node services this command uses (structural: no static import of the remote code). */
export interface AgentInstallServices {
  readonly tokens: {
    issue(
      owner: string,
    ):
      | { readonly ok: true; readonly token: string; readonly expiresAt: number }
      | { readonly ok: false; readonly reason: 'rate-limited'; readonly retryAfterMs: number };
  };
  audit(record: { action: 'token.issue'; actor: string }): boolean;
}

/** Whether `text` is the `agent install` command right now (the switch on, exactly these words). */
export function isAgentInstallCommand(text: string): boolean {
  return isNodeRegistrationOn() && GRAMMAR.test((text ?? '').trim());
}

/** The one line to paste on the machine. */
export function installCommandLine(publicUrl: string, token: string): string {
  return `curl -fsSL ${publicUrl}/agent/install.sh | SOMA_AGENT_TOKEN='${token}' bash`;
}

async function sharedServices(): Promise<AgentInstallServices> {
  const { getRemoteNodeServices } = await import('../../remote-node/services');
  return getRemoteNodeServices();
}

export class AgentInstallHandler implements CommandHandler {
  private readonly services: () => Promise<AgentInstallServices>;

  constructor(options: { services?: () => Promise<AgentInstallServices> } = {}) {
    this.services = options.services ?? sharedServices;
  }

  canHandle(text: string): boolean {
    return isAgentInstallCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const reply = async (text: string) => {
      if (ctx.postEphemeral) await ctx.postEphemeral({ text });
      else await ctx.say({ text, thread_ts: ctx.threadTs });
    };
    const { publicUrl } = getRemoteNodesConfig();
    if (!publicUrl) return { handled: false };
    let issued: Awaited<ReturnType<AgentInstallServices['tokens']['issue']>>;
    let services: AgentInstallServices;
    try {
      services = await this.services();
      issued = services.tokens.issue(ctx.user);
    } catch (error) {
      logger.error('Issuing a registration token failed', { error: (error as Error)?.name, userId: ctx.user });
      await reply('❌ 등록 토큰을 만들지 못했습니다. 잠시 뒤 다시 해 보세요.');
      return { handled: true };
    }
    if (!issued.ok) {
      const minutes = Math.max(1, Math.ceil(issued.retryAfterMs / 60_000));
      await reply(`등록 토큰은 한 시간에 몇 번까지만 만들 수 있습니다. ${minutes}분 뒤에 다시 해 보세요.`);
      return { handled: true };
    }
    services.audit({ action: 'token.issue', actor: ctx.user });
    logger.info('Registration token issued', { userId: ctx.user });
    await reply(`\`${installCommandLine(publicUrl, issued.token)}\``);
    return { handled: true };
  }
}
