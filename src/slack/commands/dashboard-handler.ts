import { USER_STILL_PENDING_TEXT } from '@soma/slack/pipeline/session-initializer';
import { getAdminUsers, isAdminUser } from '../../admin-utils';
import { issueSlackToken } from '../../conversation/oauth';
import { getViewerBaseUrl } from '../../conversation/web-server';
import { Logger } from '../../logger';
import { userSettingsStore } from '../../user-settings-store';
import { CommandParser } from '../command-parser';
import type { CommandContext, CommandHandler, CommandResult } from './types';

const logger = new Logger('DashboardHandler');

export const NOT_APPROVED_TEXT =
  '⛔ 아직 승인되지 않은 계정이라 대시보드에 로그인할 수 없습니다. 채널에서 봇을 멘션해 말을 걸면 관리자에게 승인 요청이 전달됩니다.';

/**
 * Handles the `dashboard` Slack command (issue #704).
 *
 * Flow:
 *   1. User types `dashboard` in any thread where the bot is present.
 *   2. We look up the requesting Slack user's display name and email from
 *      `UserSettingsStore` (auto-populated from `users.info`). The Slack
 *      event pipeline has already verified the user id upstream.
 *   3. We mint a JWT via `issueSlackToken` and reply with
 *      `${viewerBaseUrl}/auth/sso?token=<jwt>`.
 *
 * Who gets a link: an admin or an accepted user — or anyone while the install
 * names no admin, because then nobody can approve and nobody could ever sign in.
 * A command runs before the new-user gate, so the check is here. The URL is
 * one-click, not a credential handout — it only logs in as the sender, never as
 * someone else, because `sub` is bound to `ctx.user`.
 */
export class DashboardHandler implements CommandHandler {
  canHandle(text: string): boolean {
    return CommandParser.isDashboardCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const { user, threadTs, say, postEphemeral } = ctx;

    // #716: prefer ephemeral so the SSO URL only goes to the requester.
    // Channels with multiple members do not see the link in their
    // history, notification preview, or unread count. Fall back to a
    // thread-public reply when the dispatcher did not inject
    // postEphemeral (e.g. legacy callers, tests).
    const reply = async (text: string) => {
      if (postEphemeral) {
        await postEphemeral({ text });
      } else {
        await say({ text, thread_ts: threadTs });
      }
    };

    // Read only: a record made here (`ensureUserExists`) would be an accepted one.
    const settings = userSettingsStore.getUserSettings(user);
    if (!settings?.accepted && !isAdminUser(user) && getAdminUsers().size > 0) {
      await reply(settings ? USER_STILL_PENDING_TEXT : NOT_APPROVED_TEXT);
      return { handled: true };
    }
    const slackName = settings?.slackName || user;
    // Email is only used for display in the dashboard header. A placeholder
    // keeps the JWT payload schema stable when Slack hasn't returned an
    // email yet (no `users:read.email` scope, bot DM before first mention,
    // etc.). Dashboard authorization keys on `sub` (Slack user id), never
    // email, so this is safe.
    const email = settings?.email || `${user}@slack.local`;

    let token: string;
    try {
      token = issueSlackToken({ slackUserId: user, email, name: slackName });
    } catch (err) {
      logger.error('Failed to mint Slack SSO token', {
        error: err instanceof Error ? err.message : String(err),
        userId: user,
      });
      await reply('❌ Failed to create a dashboard login link. Check server logs.');
      return { handled: true };
    }

    const url = `${getViewerBaseUrl()}/auth/sso?token=${encodeURIComponent(token)}`;
    logger.info('Issued Slack SSO link', { userId: user });

    // Only emit the clickable `<url|label>` form — intentionally NOT the
    // raw URL again. The token is a bearer credential; printing it a
    // second time makes copy/paste from Slack logs / notification
    // previews trivial. The server-side jti store + 10-minute TTL
    // already bound the replay window, but defense in depth means not
    // echoing the credential at all. If a user needs to open the link
    // in a different browser, they can right-click → copy link on the
    // hyperlink. Issuing a fresh `dashboard` command is cheap.
    await reply(
      `🔐 *Dashboard login link* (single-use, expires in 10 minutes)\n` +
        `<${url}|Open your dashboard> — do not forward.`,
    );
    return { handled: true };
  }
}
