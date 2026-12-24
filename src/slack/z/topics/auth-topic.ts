/**
 * `auth` Block Kit topic.
 *
 * Renders the llmux card: the bot's connection, pool usage + manual account
 * switch, llmux settings, and account add/remove. Modal/button handlers live in
 * `src/slack/auth/actions.ts` and are registered on the shared Bolt app.
 *
 * The overview also shows the viewer's own llmux pools ("내 구독 풀", W13),
 * read with the viewer's stored key (`loadMyPools`) — never the admin key, and
 * only in the viewer's own DM with the bot.
 */

import { isAdminUser } from '../../../admin-utils';
import { getLlmuxSettings } from '../../../auth/auth-runtime';
import { fetchLlmuxStatus, type LlmuxStatus } from '../../../auth/llmux-client';
import { loadMyPools } from '../../../auth/user-tenant-key';
import { getLlmuxAccountTiers } from '../../../config';
import { buildCapacityView } from '../../../conversation/capacity-view';
import { Logger } from '../../../logger';
import type { RenderResult, ZTopicBinding } from '../../actions/z-settings-actions';
import {
  ACCOUNTS_IN_LLMUX_LINE,
  type AuthCardInput,
  type AuthCardViewerMode,
  buildAuthCardBlocks,
  type MyPoolsView,
} from '../../auth/builder';
import { buildAuthInfographic, describeAuthInfographic } from '../../auth/infographic-model';
import { renderAuthSummaryPng } from '../../auth/infographic-publish';
import { AUTH_ACTION_IDS } from '../../auth/views';
import type { SlackImageUploader } from '../../slack-file-image';
import type { ZBlock } from '../types';

const logger = new Logger('AuthTopic');

/**
 * Draw the summary infographic for `status` and upload it. Undefined — and the
 * card stays text — when anything on the way fails (font, resvg, upload).
 */
async function uploadSummaryImage(
  status: LlmuxStatus,
  nowMs: number,
  upload: SlackImageUploader,
): Promise<AuthCardInput['summaryImage']> {
  try {
    const view = buildCapacityView(status, getLlmuxAccountTiers(), nowMs);
    const info = buildAuthInfographic(status, view, nowMs);
    const png = await renderAuthSummaryPng(info);
    const fileId = await upload(png, `auth-capacity-${Math.floor(nowMs / 1000)}.png`);
    return { fileId, altText: describeAuthInfographic(info) };
  } catch (err) {
    logger.warn('renderAuthCard: summary picture skipped, text card only', {
      error: (err as Error)?.name,
      message: (err as Error)?.message,
    });
    return undefined;
  }
}

const cancelRow = (): ZBlock => ({
  type: 'actions',
  elements: [
    {
      type: 'button',
      action_id: AUTH_ACTION_IDS.cancel,
      text: { type: 'plain_text', text: '❌ 취소' },
      style: 'danger',
      value: 'cancel',
    },
  ],
});

/**
 * Render the `auth` card.
 *
 * Fetches `/llmux/status` (short timeout) and renders the pool. Unreachable
 * llmux renders the card with a ❌ banner instead of failing.
 *
 * Viewer-mode authorization (T3 #auth-capacity-overview):
 *   - DEFAULT (no `viewerMode`) is the READONLY overview for everyone —
 *     admins included. The admin surface is opt-in via the [Admin mode]
 *     nav button (`viewerMode:'admin'`).
 *   - `viewerMode:'admin'` is honored ONLY when `isAdminUser(userId)` —
 *     encoded card state is untrusted input, so a forged/stale admin
 *     stamp from a non-admin demotes to readonly.
 *   - `canManage` (= `isAdminUser(userId)`) is passed to the builder so
 *     the readonly overview can show the single [Admin mode] button (and
 *     the admin card its [Overview] return) without ever widening the
 *     rendered mode itself.
 *
 * The readonly overview carries the VIEWER's own pools ("내 구독 풀", W13) —
 * key name, pool names, what is left — only when `channel` is a DM (`D…`).
 * Two things keep them to the viewer there: a message or a button in the bot's
 * own DM comes from its one person, so `userId` (the sender or the clicker) is
 * that person; and a slash `/z auth`, which also works in a DM between two
 * people, is always answered ephemeral to the invoker (`ZRouter.routeToCommand`
 * → `SlashZRespond`, pinned in `src/slack/z/__tests__/router.test.ts`).
 * Anywhere else, or when the caller does not say where the card goes, one line
 * points to the DM and nothing about the pools is read. Admin mode does not
 * read them.
 */
export async function renderAuthCard(args: {
  userId: string;
  viewerMode?: AuthCardViewerMode;
  page?: number;
  /** Channel the card is shown in. The viewer's pools render only in their own bot DM; unknown → not shown. */
  channel?: string;
  /**
   * Uploads the summary infographic with the bot that will post the card. With it,
   * the card leads with the picture and the text card is returned as `fallbackBlocks`;
   * without it (or when the picture fails) the card is text only, as before.
   */
  uploadImage?: SlackImageUploader;
}): Promise<RenderResult> {
  const { userId } = args;
  const canManage = isAdminUser(userId);
  const viewerMode: AuthCardViewerMode = args.viewerMode === 'admin' && canManage ? 'admin' : 'readonly';
  const page = args.page ?? 0;
  // Read alongside the status, not after it: each has its own timeout. Never throws.
  const inViewerDm = args.channel?.startsWith('D') === true;
  const myPoolsRead: Promise<MyPoolsView> | undefined =
    viewerMode !== 'readonly' ? undefined : inViewerDm ? loadMyPools(userId) : Promise.resolve({ kind: 'dm-only' });
  let llmuxStatus: LlmuxStatus | null = null;
  let llmuxError: string | undefined;
  try {
    llmuxStatus = await fetchLlmuxStatus();
  } catch (err) {
    llmuxError = (err as Error).message;
    logger.warn(`renderAuthCard: llmux status fetch failed: ${llmuxError}`);
  }
  const myPools = await myPoolsRead;
  const nowMs = Date.now();
  const input: AuthCardInput = {
    settings: getLlmuxSettings(),
    llmuxStatus,
    llmuxError,
    viewerMode,
    nowMs,
    canManage,
    page,
    ...(myPools ? { myPools } : {}),
  };
  const summaryImage =
    llmuxStatus && args.uploadImage ? await uploadSummaryImage(llmuxStatus, nowMs, args.uploadImage) : undefined;
  const blocks = buildAuthCardBlocks(summaryImage ? { ...input, summaryImage } : input);
  blocks.push(cancelRow());
  const fallbackBlocks = summaryImage ? [...buildAuthCardBlocks(input), cancelRow()] : undefined;
  return {
    text: `🔐 Auth: llmux (${llmuxStatus ? `${llmuxStatus.accounts.length} slots, current: ${llmuxStatus.current ?? 'none'}` : 'unreachable'})`,
    blocks,
    ...(fallbackBlocks ? { fallbackBlocks } : {}),
  };
}

export function createAuthTopicBinding(): ZTopicBinding {
  return {
    topic: 'auth',
    // The card sets nothing through `/z`: llmux settings are a modal, accounts live in llmux.
    apply: async () => ({ ok: false, summary: ACCOUNTS_IN_LLMUX_LINE }),
    // No uploader: ZRespond.replace cannot see Slack refusing a fresh image, so the
    // `/z` help-card surface stays text; its [Refresh] posts through renderInPlace.
    renderCard: (args) =>
      renderAuthCard({
        userId: args.userId,
        ...(args.channel ? { channel: args.channel } : {}),
      }),
  };
}
