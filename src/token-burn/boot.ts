/**
 * The token burn monitor's production wiring (index.ts calls it once Slack is up): llmux through the live auth
 * runtime, the metrics store for the per-session token events, the release-notes channel and the admins as the
 * defaults, Slack through the bot's own client. The admin's settings and the monitor are set as the active
 * instances the settings routes read.
 */

import type { WebClient } from '@slack/web-api';
import { getAdminUsers } from '../admin-utils';
import { getAuthRuntimeSnapshot } from '../auth/auth-runtime';
import { fetchLlmuxStatus } from '../auth/llmux-client';
import { getLlmuxAccountTiers } from '../config';
import { isPrivateTask, type PrivacyLookup } from '../conversation/task-visibility';
import { Logger } from '../logger';
import { MetricsEventStore } from '../metrics/event-store';
import { modelCatalog } from '../model-catalog';
import { getConfiguredUpdateChannel } from '../release-notifier';
import {
  getActiveTokenAlertSettings,
  setActiveTokenAlertSettings,
  setTokenAlertChannelResolver,
  TokenAlertSettings,
} from './alert-settings';
import { type StatusRead, setActiveTokenBurnMonitor, TokenBurnMonitor, TokenBurnState } from './monitor';
import { groupOfModelName } from './top-sessions';

const logger = new Logger('TokenBurnMonitor');
const LLMUX_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

/** A fixed, de-identified reason: raw llmux errors can carry hosts and URLs. */
function unreachableReason(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return 'llmux admin credential required';
  if (typeof status === 'number') return `llmux error (HTTP ${status})`;
  return 'llmux unreachable';
}

async function readLlmux(): Promise<StatusRead> {
  const mode = getAuthRuntimeSnapshot().mode;
  if (mode !== 'llmux') return { ok: false, reason: `auth mode is ${mode} — llmux not in use` };
  try {
    return { ok: true, status: await fetchLlmuxStatus({ timeoutMs: LLMUX_TIMEOUT_MS }) };
  } catch (error) {
    logger.warn('Token burn: llmux status read failed', { error: (error as Error)?.message });
    return { ok: false, reason: unreachableReason(error) };
  }
}

/** A model id's provider group: llmux's catalog first, else the id's family name. */
export function groupOfModel(model: string): string | undefined {
  const id = model.replace(/\[[^\]]*\]$/, '').trim();
  return modelCatalog.getGroupFor(id) ?? groupOfModelName(id);
}

const MAX_CHANNEL_PAGES = 20;

type ChannelLister = Pick<WebClient, 'conversations'>;

/**
 * `#name` or a channel id → the id to post to. An id (`C…`, `G…`) is taken as it is. A name is looked up among the
 * channels the bot can see — public and private, every page; without the scope for private channels, public only.
 * Null when there is no such channel; a Slack failure throws.
 */
export async function resolveAlertChannel(client: ChannelLister, channel: string): Promise<string | null> {
  if (/^[CG][A-Z0-9]{2,}$/.test(channel)) return channel;
  const name = channel.replace(/^#/, '').toLowerCase();
  const find = async (types: string): Promise<string | null> => {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_CHANNEL_PAGES; page++) {
      const res = await client.conversations.list({ types, exclude_archived: true, limit: 1000, cursor });
      const hit = res.channels?.find((c) => c.name === name);
      if (hit?.id) return hit.id;
      cursor = res.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    return null;
  };
  try {
    return await find('public_channel,private_channel');
  } catch (error) {
    if ((error as { data?: { error?: string } })?.data?.error !== 'missing_scope') throw error;
    return find('public_channel');
  }
}

/**
 * A session's title as the alert may show it in a shared channel: only a task whose Slack conversation everyone can
 * read (task-visibility.ts — a private channel, a DM, an unknown channel or a session the instance no longer has
 * counts as private). A private task shows as its owner's session; its link still opens only for its owner and admins.
 */
export function shareableTitle(
  session: { title?: string; channelId?: string } | undefined,
  lookup?: PrivacyLookup,
): string | undefined {
  if (!session?.title || !session.channelId) return undefined;
  return isPrivateTask(session.channelId, lookup) ? undefined : session.title;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export interface TokenBurnBootInput {
  client: WebClient;
  dataDir: string;
  /** The session's dashboard card link (`getDashboardSessionUrl`). */
  sessionUrl(ownerId: string, sessionKey: string): string | undefined;
  /** The live session, when the instance still has it: its title and its Slack conversation. */
  session(sessionKey: string): { title?: string; channelId?: string } | undefined;
  /** The settings page's 토큰 알림 tab. */
  settingsUrl(): string | undefined;
}

let running: TokenBurnMonitor | undefined;

export function startTokenBurnMonitor(input: TokenBurnBootInput): TokenBurnMonitor {
  if (running) return running;
  const settings = getActiveTokenAlertSettings() ?? new TokenAlertSettings(input.dataDir);
  setActiveTokenAlertSettings(settings);
  setTokenAlertChannelResolver((channel) => resolveAlertChannel(input.client, channel));
  const metrics = new MetricsEventStore(input.dataDir);
  const monitor = new TokenBurnMonitor({
    readStatus: readLlmux,
    tiers: getLlmuxAccountTiers,
    // Metrics days follow the report time zone; a UTC day on each side covers any of them.
    readEvents: (sinceMs, untilMs) => metrics.readRange(utcDay(sinceMs - DAY_MS), utcDay(untilMs + DAY_MS)),
    groupOfModel,
    sessionUrl: input.sessionUrl,
    sessionTitle: (sessionKey) => shareableTitle(input.session(sessionKey)),
    settings: () => settings.get(),
    defaults: () => ({ releaseChannel: getConfiguredUpdateChannel(), admins: [...getAdminUsers()] }),
    slack: {
      resolveChannel: (channel) => resolveAlertChannel(input.client, channel),
      post: async (channel, text, threadTs) => {
        const result = await input.client.chat.postMessage({
          channel,
          text,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
        return { ts: result.ts };
      },
    },
    settingsUrl: input.settingsUrl,
    state: new TokenBurnState(input.dataDir),
  });
  setActiveTokenBurnMonitor(monitor);
  monitor.start();
  running = monitor;
  logger.info('Token burn monitor started (hourly)');
  return monitor;
}

export function stopTokenBurnMonitor(): void {
  running?.stop();
  running = undefined;
}
