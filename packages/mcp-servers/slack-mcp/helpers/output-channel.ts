/**
 * #1584 — the channels a cron job's turn reads and posts in beside its own thread: the ones the job's owner declared on
 * the job (`cron output <name> <#channel>`), and nothing else. The bot token stays in this server; the model sees none.
 */
import type { WebClient } from '@slack/web-api';
import type { JobOutput } from '../types.js';
import { formatSingleMessage } from './message-formatter.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface ReadChannelArgs {
  channel?: unknown;
  thread_ts?: string;
  oldest?: string;
  latest?: string;
  limit?: number;
  cursor?: string;
  include_metadata?: boolean;
  include_blocks?: boolean;
}

export interface PostChannelArgs {
  channel?: unknown;
  text?: unknown;
  blocks?: unknown;
  metadata?: unknown;
  thread_ts?: string;
}

export interface UpdateChannelArgs {
  channel?: unknown;
  ts?: unknown;
  text?: unknown;
  blocks?: unknown;
}

const NO_TEXT = 'text is required (with blocks it is what a notification shows)';

export class OutputChannels {
  private readonly seen = new Set<string>();

  constructor(
    private readonly slack: WebClient,
    /** Posts once: a lost answer must not become a second report in a team's channel. */
    private readonly poster: WebClient,
    private readonly job: JobOutput,
  ) {}

  /** `channel` when this job may use it; throws what the model needs to know otherwise. */
  async open(channel: unknown): Promise<string> {
    const { job, owner, channels } = this.job;
    if (typeof channel !== 'string' || !channels.includes(channel)) {
      throw new Error(
        `The cron job "${job}" may not use the channel ${JSON.stringify(channel)}. ` +
          (channels.length > 0 ? `Its output channels: ${channels.join(', ')}. ` : 'It has no output channel yet. ') +
          `Only its owner sets them, by typing in Slack: cron output ${job} <#channel> [<#channel> …]. ` +
          'Say that in your own thread; do not post any other way (no bot token, no .env).',
      );
    }
    if (!this.seen.has(channel)) {
      if (!(await this.ownerSees(channel))) {
        throw new Error(`${channel} is a private channel and the job's owner (${owner}) is not a member of it.`);
      }
      this.seen.add(channel);
    }
    return channel;
  }

  /** The bot is in private channels its people are not in: what the owner cannot open, their job does not either. */
  private async ownerSees(channel: string): Promise<boolean> {
    const { channel: info } = await this.slack.conversations.info({ channel });
    if (info?.is_private === false) return true;
    let cursor: string | undefined;
    do {
      const page = await this.slack.conversations.members({ channel, limit: 200, ...(cursor ? { cursor } : {}) });
      if (page.members?.includes(this.job.owner)) return true;
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return false;
  }

  /** `threadTs` when the message at its top is this bot's own: a job answers under its reports, not under people. */
  async ownThread(channel: string, threadTs: string): Promise<string> {
    const [{ user_id, bot_id }, { messages }] = await Promise.all([
      this.slack.auth.test(),
      this.slack.conversations.replies({ channel, ts: threadTs, limit: 1 }),
    ]);
    const root = messages?.find((m) => m.ts === threadTs);
    const own = root && ((!!bot_id && root.bot_id === bot_id) || (!!user_id && root.user === user_id));
    if (!own) throw new Error(`thread_ts ${threadTs} is not a message this bot posted in ${channel}.`);
    return threadTs;
  }

  /** One page of a declared channel, or of a thread in it, oldest first. */
  async read(args: ReadChannelArgs) {
    const channel = await this.open(args.channel);
    const range = {
      channel,
      limit: Math.min(Math.max(Math.trunc(Number(args.limit) || DEFAULT_LIMIT), 1), MAX_LIMIT),
      ...(args.oldest ? { oldest: String(args.oldest) } : {}),
      ...(args.latest ? { latest: String(args.latest) } : {}),
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(args.include_metadata ? { include_all_metadata: true } : {}),
    };
    const page = args.thread_ts
      ? await this.slack.conversations.replies({ ...range, ts: args.thread_ts })
      : await this.slack.conversations.history(range);
    const messages: any[] = [...(page.messages ?? [])];
    // Slack gives a channel newest first and a thread oldest first.
    if (!args.thread_ts) messages.reverse();
    const names = await this.namesOf(messages);
    return {
      channel,
      ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}),
      returned: messages.length,
      messages: messages.map((m) => ({
        ...formatSingleMessage(m),
        ...(names.has(m.user) ? { user_name: names.get(m.user) } : {}),
        ...(m.thread_ts && m.thread_ts !== m.ts ? { thread_ts: m.thread_ts } : {}),
        ...(m.reply_count ? { reply_count: m.reply_count } : {}),
        ...(args.include_metadata && m.metadata ? { metadata: m.metadata } : {}),
        ...(args.include_blocks && m.blocks ? { blocks: m.blocks } : {}),
      })),
      // Older messages of the channel, later ones of a thread.
      ...(page.response_metadata?.next_cursor ? { next_cursor: page.response_metadata.next_cursor } : {}),
    };
  }

  /** People's real names: a channel's history carries ids. A name that cannot be read is left out. */
  private async namesOf(messages: any[]): Promise<Map<string, string>> {
    const ids = [...new Set(messages.filter((m) => m.user && !m.bot_id).map((m) => m.user as string))];
    const names = new Map<string, string>();
    await Promise.all(
      ids.map(async (user) => {
        try {
          const info = (await this.slack.users.info({ user })).user;
          const name = info?.real_name || info?.profile?.real_name || info?.name;
          if (name) names.set(user, name);
        } catch {
          // The message still says who by id.
        }
      }),
    );
    return names;
  }

  /** One new message in a declared channel, or one reply under the bot's own message there. */
  async post(args: PostChannelArgs): Promise<{ posted: true; channel: string; ts: string; permalink: string }> {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) throw new Error(NO_TEXT);
    const channel = await this.open(args.channel);
    const threadTs = args.thread_ts ? await this.ownThread(channel, args.thread_ts) : undefined;
    let ts: string | undefined;
    try {
      ({ ts } = await this.poster.chat.postMessage({
        channel,
        text,
        ...(args.blocks ? { blocks: args.blocks } : {}),
        ...(args.metadata ? { metadata: args.metadata } : {}),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
      } as Parameters<WebClient['chat']['postMessage']>[0]));
    } catch (error) {
      // Slack said no: nothing is there. Anything else is an answer that did not come.
      if ((error as { data?: { error?: string } })?.data?.error) throw error;
      throw new Error(
        `Slack did not answer (${error instanceof Error ? error.message : String(error)}): the message may have been posted. ` +
          'Read the channel with get_channel_messages before you post it again.',
      );
    }
    if (!ts) throw new Error('Slack accepted the message but returned no ts');
    let permalink = '';
    try {
      permalink = (await this.slack.chat.getPermalink({ channel, message_ts: ts })).permalink || '';
    } catch {
      // It is posted; only its link is missing.
    }
    return { posted: true, channel, ts, permalink };
  }

  /** Change a message there: Slack lets the bot change its own only. Blocks it is not given stay as they were. */
  async update(args: UpdateChannelArgs): Promise<{ updated: true; channel: string; ts: string }> {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) throw new Error(NO_TEXT);
    if (typeof args.ts !== 'string' || !args.ts) throw new Error('ts is required: the message this bot posted there');
    const channel = await this.open(args.channel);
    const { ts } = args;
    await this.slack.chat.update({
      channel,
      ts,
      text,
      ...(args.blocks ? { blocks: args.blocks } : {}),
    } as Parameters<WebClient['chat']['update']>[0]);
    return { updated: true, channel, ts };
  }
}
