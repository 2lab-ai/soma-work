import { applyProjects, renderProjectsCard } from '../z/topics/projects-topic';
import type { CommandContext, CommandHandler, CommandResult } from './types';

/** `projects`, `projects status`, `projects on|off` (and `set on|off`, as `/z` translates it); any other words are chat. */
const PROJECTS_COMMAND = /^\/?projects(?:\s+(?:set\s+)?(status|on|off|true|false|enable|disable))?\s*$/i;

/** The per-user switch for the dashboard's projects: bare or `status` shows its card, `on|off` sets it. */
export class ProjectsHandler implements CommandHandler {
  canHandle(text: string): boolean {
    return PROJECTS_COMMAND.test(text.trim());
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const { user, text, threadTs, say } = ctx;
    const arg = text.trim().match(PROJECTS_COMMAND)?.[1]?.toLowerCase();
    if (!arg || arg === 'status') {
      const { text: fallback, blocks } = await renderProjectsCard({ userId: user, issuedAt: Date.now() });
      await say({ text: fallback ?? '🗂️ 프로젝트', blocks, thread_ts: threadTs });
      return { handled: true };
    }
    const result = await applyProjects({ userId: user, value: arg });
    await say({
      text: `${result.ok ? '✅ ' : ''}${result.summary}\n\n${result.description ?? ''}`.trim(),
      thread_ts: threadTs,
    });
    return { handled: true };
  }
}
