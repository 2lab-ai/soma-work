/**
 * #1584 — the channels a cron job's turn reads and posts in beside its own thread: the ones the job's owner declared on
 * the job (`cron output <name> <#channel>`), and nothing else. Every call asks anew what is declared and what the owner
 * can see: a turn may run for hours. The bot token stays in this server; the model sees none.
 *
 * A declared person (`cron output <name> <@person>`) is their DM with the bot. That DM is theirs, not the job owner's:
 * the job posts there, and reads, answers and changes only what it posted there itself.
 */
import { ErrorCode, type WebClient } from '@slack/web-api';
import type { JobOutput } from '../types.js';
import { formatSingleMessage } from './message-formatter.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** So many names are asked for at a time: more, and Slack's rate limit holds up every call of the turn. */
const NAMES_AT_ONCE = 40;
/** What a job's posts carry in their metadata: a job changes only what it posted itself. */
const MARK = 'cron_job';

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
  /** Read by the server, which knows where a file may come from; `post` sees `text` alone. */
  text_file?: unknown;
  blocks?: unknown;
  metadata?: unknown;
  thread_ts?: string;
}

export interface PostedInChannel {
  posted: true;
  channel: string;
  ts: string;
  permalink: string;
  warning?: string;
}

export interface UpdateChannelArgs {
  channel?: unknown;
  ts?: unknown;
  text?: unknown;
  blocks?: unknown;
}

/** A person among the output channels. */
const isPerson = (id: string): boolean => /^[UW]/.test(id);
/** Where a person's messages from the bot are. */
const isDm = (at: string): boolean => at.startsWith('D');

const NO_TEXT = 'text is required (with blocks it is what a notification shows)';

/** What only decorates an answer (people's names, a permalink) is waited for this long. */
const NICE_TO_HAVE_MS = 3_000;

/** Errors Slack answers with when it failed itself: the message may be there all the same. */
const SLACK_FAILED = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);

/**
 * Blocks that only show something. A button or a field under the bot's name would be handled by the bot as its own
 * (it goes by `action_id`), so what a model writes has none: a kind that is not here is refused.
 */
const SHOWING = new Set(['section', 'header', 'divider', 'context', 'image', 'rich_text', 'markdown', 'table']);
const SHOWING_IN_CONTEXT = new Set(['mrkdwn', 'plain_text', 'image']);

function shownOnly(blocks: unknown): unknown[] | undefined {
  if (blocks === undefined || blocks === null) return undefined;
  const typeOf = (part: unknown): string => String((part as { type?: unknown } | null)?.type);
  const refused = !Array.isArray(blocks)
    ? 'something that is no list'
    : blocks
        .flatMap((block): string[] => {
          if (!SHOWING.has(typeOf(block))) return [typeOf(block)];
          const { accessory, elements } = block as { accessory?: unknown; elements?: unknown };
          const inside = typeOf(block) === 'context' && Array.isArray(elements) ? elements.map(typeOf) : [];
          return [
            ...(accessory !== undefined && typeOf(accessory) !== 'image' ? [typeOf(accessory)] : []),
            ...inside.filter((type) => !SHOWING_IN_CONTEXT.has(type)),
          ];
        })
        .at(0);
  if (refused === undefined) return blocks as unknown[];
  throw new Error(
    `blocks may only show something (${[...SHOWING].join(', ')}; an accessory: image), not ${refused}. Write a link as text.`,
  );
}

/** What `work` gives, or `otherwise` when it fails or takes longer than it is worth. */
async function inTime<T>(work: Promise<T>, otherwise: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((done) => {
    timer = setTimeout(done, NICE_TO_HAVE_MS, otherwise);
  });
  try {
    return await Promise.race([work.catch(() => otherwise), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What Slack does not say in time is taken for a guest. */
const isGuest = (account: { is_restricted?: boolean; is_ultra_restricted?: boolean } | undefined): boolean =>
  !account || account.is_restricted === true || account.is_ultra_restricted === true;

const notThisJobs = (ts: string): Error =>
  new Error(`${ts} is not a message this cron job posted: only its own can be changed, or answered in a DM.`);

const maybePosted = (why: string, threadTs?: string): Error =>
  new Error(
    `Slack did not say whether it took it (${why}): it may have been posted. ` +
      `Read ${threadTs ? `the thread (thread_ts ${threadTs})` : 'the channel'} with get_channel_messages before you post it again.`,
  );

export class OutputChannels {
  constructor(
    private readonly slack: WebClient,
    /** Posts once: a lost answer must not become a second report in a team's channel. */
    private readonly poster: WebClient,
    /** What the job may do now; undefined: nothing any more (it is gone, or its project stopped it). */
    private readonly job: () => JobOutput | undefined,
    /** People's names, kept as long as the turn. */
    private readonly names = new Map<string, string>(),
  ) {}

  /**
   * Where `channel` is in Slack (a person: their DM with the bot) when this job may use it now; throws what the model
   * needs to know otherwise.
   */
  async open(channel: unknown): Promise<string> {
    const { job, owner, declared } = this.declared(channel);
    let at = declared;
    if (isPerson(declared)) at = await this.dmWith(declared, owner, job);
    else if (!(await this.sees(owner, declared))) {
      throw new Error(
        `The owner of the cron job "${job}" (${owner}) is not a member of ${declared}, so it may not use it.`,
      );
    }
    // The owner may have changed the list while Slack was asked.
    this.declared(channel);
    return at;
  }

  /** The bot's DM with `person`. A guest of the workspace does not reach everyone there: their job writes to them only. */
  private async dmWith(person: string, owner: string, job: string): Promise<string> {
    const [to, from] = await Promise.all([this.account(person), this.account(owner)]);
    if (!to || to.deleted || to.is_bot) {
      throw new Error(`${person} gets no DM: the account is closed, is a bot's, or Slack did not say in time.`);
    }
    if (from?.deleted || (person !== owner && isGuest(from))) {
      throw new Error(
        `The owner of the cron job "${job}" (${owner}) may not write to ${person}, so it may not either.`,
      );
    }
    const { channel } = await this.slack.conversations.open({ users: person });
    if (!channel?.id) throw new Error(`Slack opened no DM with ${person}`);
    return channel.id;
  }

  /** What Slack says of someone's account; undefined when it does not say in time. */
  private account(user: string) {
    return inTime(
      this.slack.users.info({ user }).then((answer) => answer.user),
      undefined,
    );
  }

  private declared(channel: unknown): JobOutput & { declared: string } {
    const now = this.job();
    if (!now) throw new Error('This cron job may not use any channel now: it was deleted, or its project stopped it.');
    const { job, channels } = now;
    if (typeof channel === 'string' && channels.includes(channel)) return { ...now, declared: channel };
    throw new Error(
      `The cron job "${job}" may not use the channel ${JSON.stringify(channel)}. ` +
        (channels.length > 0 ? `Its output channels: ${channels.join(', ')}. ` : 'It has no output channel yet. ') +
        `Only its owner sets them, by typing in Slack: cron output ${job} <#channel> … (or <@person>: the bot's DM to them). ` +
        'Say that in your own thread; do not post any other way (no bot token, no .env).',
    );
  }

  /**
   * The bot is in channels its people are not in: what the owner cannot open, their job does not either. Everyone opens
   * a public channel but a guest of the workspace, who has only those they are in.
   */
  private async sees(owner: string, channel: string): Promise<boolean> {
    const [{ channel: info }, person] = await Promise.all([
      this.slack.conversations.info({ channel }),
      this.account(owner),
    ]);
    if (person?.deleted) return false;
    if (info?.is_private === false && !isGuest(person)) return true;
    let cursor: string | undefined;
    do {
      const page = await this.slack.conversations.members({ channel, limit: 1000, ...(cursor ? { cursor } : {}) });
      if (page.members?.includes(owner)) return true;
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return false;
  }

  /**
   * `threadTs` when the message at its top is this bot's own: a job answers under its reports, not under people. In a
   * DM it is this job's own: the bot's other messages there are that person's cards.
   */
  async ownThread(channel: string, threadTs: string): Promise<string> {
    const message = await this.ownMessage(channel, threadTs);
    if (isDm(channel) && !this.isMine(message)) throw notThisJobs(threadTs);
    return threadTs;
  }

  /** This job posted it: its posts carry its id. */
  private isMine({ metadata }: { metadata?: { event_payload?: object } }): boolean {
    const by = (metadata?.event_payload as Record<string, unknown> | undefined)?.[MARK];
    return by !== undefined && by === this.job()?.id;
  }

  /** The message `ts` in `channel`, which this bot posted; throws for anyone else's. */
  private async ownMessage(channel: string, ts: string): Promise<{ metadata?: { event_payload?: object } }> {
    const [{ user_id, bot_id }, { messages }] = await Promise.all([
      this.slack.auth.test(),
      // A reply comes with the message its thread is under.
      this.slack.conversations.replies({
        channel,
        ts,
        oldest: ts,
        latest: ts,
        inclusive: true,
        limit: 10,
        include_all_metadata: true,
      }),
    ]);
    const message = messages?.find((m) => m.ts === ts);
    const own = message && ((!!bot_id && message.bot_id === bot_id) || (!!user_id && message.user === user_id));
    if (!own) throw new Error(`${ts} is not a message this bot posted in ${channel}.`);
    return message;
  }

  /**
   * Put something in the channel, once: `work` sends it a single time. Slack's no means nothing is there; its own
   * failure, or an answer that did not come, says nothing of that. `threadTs`: where to look for it then.
   */
  async once<T>(work: () => Promise<T>, threadTs?: string): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const { code, data } = (error ?? {}) as { code?: string; data?: { error?: string } };
      if (code === ErrorCode.RateLimitedError || (data?.error && !SLACK_FAILED.has(data.error))) throw error;
      throw maybePosted(error instanceof Error ? error.message : String(error), threadTs);
    }
  }

  /** One page of a declared channel, or of a thread in it, oldest first; of a DM, what this job posted there. */
  async read(args: ReadChannelArgs) {
    const channel = await this.open(args.channel);
    const dm = isDm(channel);
    const range = {
      channel,
      limit: Math.min(Math.max(Math.trunc(Number(args.limit) || DEFAULT_LIMIT), 1), MAX_LIMIT),
      ...(args.oldest ? { oldest: String(args.oldest) } : {}),
      ...(args.latest ? { latest: String(args.latest) } : {}),
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(args.include_metadata || dm ? { include_all_metadata: true } : {}),
    };
    const page = args.thread_ts
      ? await this.slack.conversations.replies({ ...range, ts: args.thread_ts })
      : await this.slack.conversations.history(range);
    const messages: any[] = (page.messages ?? []).filter((m) => !dm || this.isMine(m));
    // Slack gives a channel newest first and a thread oldest first.
    if (!args.thread_ts) messages.reverse();
    const names = await this.namesOf(messages);
    return {
      channel: args.channel,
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
      // There are more in the range, with or without a cursor (Slack gives none for some ranges).
      ...(page.has_more ? { has_more: true } : {}),
      // The page before this one in a channel (older messages), the page after it in a thread.
      ...(page.response_metadata?.next_cursor ? { next_cursor: page.response_metadata.next_cursor } : {}),
    };
  }

  /** People's real names: a channel's history carries ids. A name that cannot be read, or not soon, is left out. */
  private async namesOf(messages: any[]): Promise<Map<string, string>> {
    const ids = [...new Set(messages.filter((m) => m.user && !m.bot_id).map((m) => m.user as string))];
    const unknown = ids.filter((id) => !this.names.has(id)).slice(0, NAMES_AT_ONCE);
    const asked = unknown.map(async (user) => {
      // Not on the client that posts wait for: a rate limit on names would hold them up.
      const info = (await this.poster.users.info({ user })).user;
      const name = info?.real_name || info?.profile?.real_name || info?.name;
      if (name) this.names.set(user, name);
    });
    await inTime(
      Promise.allSettled(asked).then(() => undefined),
      undefined,
    );
    return new Map(this.names);
  }

  /** One new message in a declared channel, or one reply under the bot's own message there. */
  async post(args: PostChannelArgs): Promise<PostedInChannel> {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) throw new Error(NO_TEXT);
    const blocks = shownOnly(args.blocks);
    const threadTs = args.thread_ts ? await this.ownThread(await this.open(args.channel), args.thread_ts) : undefined;
    const channel = await this.open(args.channel);
    const { ts, message } = await this.once(
      () =>
        this.poster.chat.postMessage({
          channel,
          text,
          ...(blocks ? { blocks } : {}),
          metadata: this.marked(args.metadata),
          ...(threadTs ? { thread_ts: threadTs } : {}),
          unfurl_links: false,
          unfurl_media: false,
        } as Parameters<WebClient['chat']['postMessage']>[0]),
      threadTs,
    );
    if (!ts) throw maybePosted('its answer names no message', threadTs);
    // It is posted: only its link would be missing.
    const link = this.slack.chat.getPermalink({ channel, message_ts: ts }).then((r) => r.permalink || '');
    const permalink = await inTime(link, '');
    // Slack posts a reply to a message that was just deleted at the channel's top level.
    const alone = threadTs !== undefined && message !== undefined && message.thread_ts !== threadTs;
    return {
      posted: true,
      channel: String(args.channel),
      ts,
      permalink,
      ...(alone ? { warning: `${threadTs} is gone: this stands in the channel by itself, not under it` } : {}),
    };
  }

  /** The model's metadata, if any, with the mark of the job it posts for. */
  private marked(metadata: unknown): { event_type: string; event_payload: Record<string, unknown> } {
    const { event_type, event_payload } = (metadata ?? {}) as { event_type?: unknown; event_payload?: object };
    return {
      event_type: typeof event_type === 'string' && event_type ? event_type : 'cron_output',
      event_payload: { ...event_payload, [MARK]: this.job()?.id },
    };
  }

  /**
   * Change a message this job posted there: the bot also posts other jobs' reports and the host's cards. It becomes what
   * is given: without blocks, its text alone (Slack does not say the same thing of them everywhere).
   */
  async update(args: UpdateChannelArgs): Promise<{ updated: true; channel: string; ts: string }> {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) throw new Error(NO_TEXT);
    if (typeof args.ts !== 'string' || !args.ts) throw new Error('ts is required: the message this bot posted there');
    const blocks = shownOnly(args.blocks);
    const { ts } = args;
    if (!this.isMine(await this.ownMessage(await this.open(args.channel), ts))) throw notThisJobs(ts);
    const channel = await this.open(args.channel);
    await this.slack.chat.update({
      channel,
      ts,
      text,
      blocks: blocks ?? [],
    } as Parameters<WebClient['chat']['update']>[0]);
    return { updated: true, channel: String(args.channel), ts };
  }
}
