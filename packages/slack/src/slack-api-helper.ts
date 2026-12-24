import type { App } from '@slack/bolt';
import { type LaneCallOptions, LaneScheduler } from '@soma/common/lane-scheduler';
import { Logger } from '@soma/common/logger';

export interface SlackAuthContext {
  userId: string;
  teamId: string;
  url: string;
  enterpriseId?: string;
  /** Bot's Slack username/handle (from auth.test response) */
  botName?: string;
}

export interface MessageOptions {
  threadTs?: string;
  blocks?: any[];
  attachments?: any[];
  unfurlLinks?: boolean;
  unfurlMedia?: boolean;
}

/**
 * A bot message that landed INSIDE a thread.
 *
 * `threadTs` is where Slack actually put it, not necessarily where the caller
 * asked for it (a dead `thread_ts` is silently dropped — see
 * {@link SlackApiHelper.postMessage}). `kind` separates an ordinary
 * `chat.postMessage` from a `chat.startStream` message, which is posted by
 * `TurnSurface` through the raw client and therefore reports itself, and from
 * `user` — an INBOUND human reply, which this helper never sends and which the
 * message ingress therefore reports on its behalf (a user's own reply pushes
 * the panel up exactly like a bot message does).
 */
export interface ThreadPostEvent {
  channel: string;
  threadTs: string;
  ts: string;
  kind: 'post' | 'stream' | 'user';
}

export type ThreadPostListener = (event: ThreadPostEvent) => void;

/**
 * Rate limiting 설정
 */
interface RateLimitConfig {
  bucketSize: number; // 최대 버스트 크기
  refillRate: number; // 초당 리필 토큰 수
  minInterval: number; // 최소 요청 간격 (ms)
  maxQueueSize: number; // 최대 큐 크기 (초과 시 oldest drop)
  maxInFlight: number; // 동시에 나가 있는 요청 수
}

/** How one call rides the rate-limit queue. Only the queue POSITION is negotiable. */
export interface EnqueueOptions {
  /**
   * Put this call ahead of the ordinary ones. For calls a human is waiting on RIGHT NOW (the queue-control reactions, a
   * modal), not for anything a background loop emits. Slack's limits still apply.
   */
  priority?: boolean;
}

/** How long a user's or a channel's looked-up record is used before it is asked for again. */
const LOOKUP_TTL_MS = 5 * 60 * 1000;
const LOOKUP_LIMIT = 1000;
/** Messages whose thread is remembered. */
const KNOWN_THREADS_LIMIT = 5000;

function setBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.set(key, value);
  if (map.size <= limit) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

interface UpdateMessageOptions {
  unfurlLinks?: boolean;
  unfurlMedia?: boolean;
}

/** Max length of a DERIVED fallback. Caller-supplied text is never truncated. */
const DERIVED_FALLBACK_MAX_LENGTH = 300;

/** Payload shape the rendered-empty guard inspects (post + update share it). */
export interface RenderedMessagePayload {
  text?: string;
  blocks?: unknown[];
  attachments?: unknown[];
}

/** Read-only view of the few named fields the guard is allowed to look at. */
type RenderedNode = Record<string, unknown>;

/** Collapse whitespace; `undefined` when the value is missing or whitespace-only. */
function meaningful(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : undefined;
}

/** `undefined` for anything that is not a plain object node. */
function asNode(value: unknown): RenderedNode | undefined {
  return value && typeof value === 'object' ? (value as RenderedNode) : undefined;
}

/** Text of a Slack text object (`{type:'mrkdwn'|'plain_text', text}`) at a known position. */
function textObject(value: unknown): string | undefined {
  return meaningful(asNode(value)?.text);
}

/**
 * Text carried by `rich_text` children. Only `text` fields authored for display
 * are read — `url`/`user_id`/`channel_id` and friends are never echoed.
 */
function richTextContent(elements: unknown): string | undefined {
  if (!Array.isArray(elements)) {
    return undefined;
  }
  for (const element of elements) {
    const node = asNode(element);
    if (!node) {
      continue;
    }
    const own = meaningful(node.text);
    if (own) {
      return own;
    }
    const nested = richTextContent(node.elements);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

/**
 * First human-meaningful string in a block list, in document order.
 *
 * Deliberately narrow: only the block types that actually carry prose are
 * recognized. `divider`/`actions`/`input` carry no message content (a button
 * label is a control, not the message), and no arbitrary metadata
 * (`url`, `image_url`, `value`, `block_id`, …) is traversed or echoed.
 */
function blocksContent(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) {
    return undefined;
  }
  for (const block of blocks) {
    const node = asNode(block);
    if (!node) {
      continue;
    }
    switch (typeof node.type === 'string' ? node.type : '') {
      case 'section': {
        const body = textObject(node.text);
        if (body) {
          return body;
        }
        if (Array.isArray(node.fields)) {
          for (const field of node.fields) {
            const fieldText = textObject(field);
            if (fieldText) {
              return fieldText;
            }
          }
        }
        break;
      }
      case 'header': {
        const header = textObject(node.text);
        if (header) {
          return header;
        }
        break;
      }
      case 'context': {
        if (Array.isArray(node.elements)) {
          for (const element of node.elements) {
            // context elements are text objects or image elements (alt_text).
            const elementText = textObject(element) || meaningful(asNode(element)?.alt_text);
            if (elementText) {
              return elementText;
            }
          }
        }
        break;
      }
      case 'markdown': {
        const markdown = meaningful(node.text);
        if (markdown) {
          return markdown;
        }
        break;
      }
      case 'image': {
        const alt = meaningful(node.alt_text) || textObject(node.title);
        if (alt) {
          return alt;
        }
        break;
      }
      case 'rich_text': {
        const rich = richTextContent(node.elements);
        if (rich) {
          return rich;
        }
        break;
      }
      default:
        break;
    }
  }
  return undefined;
}

/** First human-meaningful string in an attachment list, in document order. */
function attachmentsContent(attachments: unknown): string | undefined {
  if (!Array.isArray(attachments)) {
    return undefined;
  }
  for (const attachment of attachments) {
    const node = asNode(attachment);
    if (!node) {
      continue;
    }
    // `fallback` is Slack's own accessibility string — prefer it when present.
    const direct =
      meaningful(node.fallback) || meaningful(node.text) || meaningful(node.title) || meaningful(node.pretext);
    if (direct) {
      return direct;
    }
    if (Array.isArray(node.fields)) {
      for (const field of node.fields) {
        const fieldNode = asNode(field);
        const fieldText = meaningful(fieldNode?.title) || meaningful(fieldNode?.value);
        if (fieldText) {
          return fieldText;
        }
      }
    }
    const nested = blocksContent(node.blocks);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

/**
 * Central rendered-empty guard (U11 / A23) — the ONE place that decides what
 * top-level `text` a Slack message carries.
 *
 * - Non-blank caller text is returned unchanged, byte for byte.
 * - Blank text + meaningful blocks/attachments derives an accessibility
 *   fallback from the first prose the message actually renders (section /
 *   header / context / markdown / image alt_text / rich_text text, attachment
 *   fallback / text / title / pretext / fields / nested blocks), collapsed to a
 *   single line and capped at {@link DERIVED_FALLBACK_MAX_LENGTH}. Attachment-only
 *   messages are ALLOWED — `docs/misc/reference/slack-block-kit.md:83` only
 *   requires that a top-level `text` fallback exist.
 * - A payload with nothing meaningful to render (no text, empty blocks, or only
 *   controls such as `divider`/`actions`) is rejected here, before the API call,
 *   with an explicit Error. Nothing is silently dropped: the original blocks and
 *   attachments are never rewritten or sanitized, only read.
 *
 * An update whose text is blank AND whose blocks/attachments render nothing is
 * rejected too — clearing a message is done by `deleteMessage` or by updating to
 * an explicit marker text (e.g. `actions/click-classifier.ts` STALE_CLICK_TEXT),
 * never by pushing a message the reader sees as empty.
 */
export function resolveRenderedMessageText(payload: RenderedMessagePayload, apiMethod: string): string {
  if (typeof payload.text === 'string' && payload.text.trim().length > 0) {
    return payload.text;
  }

  const derived = blocksContent(payload.blocks) || attachmentsContent(payload.attachments);
  if (derived) {
    return derived.length > DERIVED_FALLBACK_MAX_LENGTH
      ? `${derived.slice(0, DERIVED_FALLBACK_MAX_LENGTH - 1)}…`
      : derived;
  }

  throw new Error(
    `${apiMethod}: refusing to send a rendered-empty message — text is blank and blocks/attachments carry no meaningful content`,
  );
}

const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  bucketSize: 10, // 최대 10개 버스트
  refillRate: 3, // 초당 3개 리필
  minInterval: 20, // 최소 20ms 간격
  maxQueueSize: 200, // 최대 큐 크기 (초과 시 oldest drop)
  maxInFlight: 8,
};

/**
 * Slack API 호출을 위한 헬퍼 클래스
 * Slack Web API를 래핑하여 일관된 에러 처리와 로깅 제공
 * Rate limiting을 통해 API 리미트 방지
 */
export class SlackApiHelper {
  private logger = new Logger('SlackApiHelper');
  private botUserId: string | null = null;
  private authContext: SlackAuthContext | null = null;

  /**
   * Every call goes through here. Calls that change one thread's messages run one after another in the order they were
   * asked for; everything else overlaps. It used to be one call at a time for the whole bot, each waiting for the
   * round trip of the one before it.
   */
  private readonly scheduler: LaneScheduler;
  /** `channel:ts` → the thread that message is in: an edit names only the message. */
  private readonly threadOf = new Map<string, string>();
  private readonly lookups = new Map<string, { at: number; value: Promise<any> }>();

  /**
   * The HOST's single thread-post hook. Set by whoever composes the app; kept
   * separate from {@link addThreadPostListener} so a component that subscribes
   * (the thread panel) can never clobber the host's assignment, and vice versa.
   */
  onThreadPost?: ThreadPostListener;
  private threadPostListeners = new Set<ThreadPostListener>();

  constructor(
    private app: App,
    rateLimit?: Partial<RateLimitConfig>,
  ) {
    this.scheduler = new LaneScheduler({
      ...DEFAULT_RATE_LIMIT,
      ...rateLimit,
      retryAfterMs: (error) => {
        const data = (error as { data?: { error?: string; headers?: Record<string, string> } } | undefined)?.data;
        return data?.error === 'ratelimited'
          ? Number.parseInt(data.headers?.['retry-after'] || '5', 10) * 1000
          : undefined;
      },
      // `data.error` is the evidence shape every caller already reads for "nothing was created" (see
      // `DEFINITIVE_POST_REJECTIONS` in thread-surface.ts): a dropped call provably never ran.
      overflowError: () =>
        Object.assign(new Error('Queue overflow: dropped oldest request'), { data: { error: 'queue_overflow' } }),
      onEvent: (event) => {
        if (event.type === 'waiting-for-token') this.logger.debug('Rate limit: waiting for token', event);
        else if (event.type === 'rate-limited') this.logger.warn('Slack rate limited, waiting', event);
        else this.logger.warn('Queue overflow: dropped oldest request', event);
      },
    });
  }

  /**
   * Get the underlying Slack WebClient for direct API access
   */
  getClient() {
    return this.app.client;
  }

  /**
   * Subscribe to thread posts. Returns the unsubscribe function.
   *
   * Exists because the thread panel has to learn that something was posted
   * BELOW it (it can only stay at the tail by re-posting itself), and a
   * per-sender notification would miss whichever sender is added next. Every
   * message that goes through this helper reports itself here, once.
   */
  addThreadPostListener(listener: ThreadPostListener): () => void {
    this.threadPostListeners.add(listener);
    return () => {
      this.threadPostListeners.delete(listener);
    };
  }

  /**
   * Announce a thread message. Public because `TurnSurface` posts its B1 stream
   * through the raw client (`chat.startStream`), so the only component that can
   * report that message is that one.
   *
   * A listener fault is swallowed: the post has already happened, and letting a
   * UI subscriber's exception propagate would fail the send that succeeded.
   */
  notifyThreadPost(event: ThreadPostEvent): void {
    if (!event.threadTs || !event.ts) {
      return;
    }
    this.rememberThread(event.channel, event.ts, event.threadTs);
    for (const listener of [this.onThreadPost, ...this.threadPostListeners]) {
      if (!listener) {
        continue;
      }
      try {
        listener(event);
      } catch (error) {
        this.logger.warn('thread-post listener failed', { channel: event.channel, ts: event.ts, error });
      }
    }
  }

  /** `method` is Slack's name for the call: Slack limits each method by itself. */
  private enqueue<T>(method: string, execute: () => Promise<T>, call: Omit<LaneCallOptions, 'group'> = {}): Promise<T> {
    return this.scheduler.run(execute, { ...call, group: method });
  }

  /** Waits until every call asked for so far is answered, at most `timeoutMs`. */
  idle(timeoutMs: number): Promise<boolean> {
    return this.scheduler.idle(timeoutMs);
  }

  private rememberThread(channel: string, ts: string, threadTs: string): void {
    setBounded(this.threadOf, `${channel}:${ts}`, threadTs, KNOWN_THREADS_LIMIT);
  }

  /**
   * The lane of a message: its thread's. A message this process did not see posted (from before a restart) is taken for
   * a thread's first one: its edits keep their order among themselves, not against the thread's new messages.
   */
  private laneOfMessage(channel: string, ts: string): string {
    return `${channel}:${this.threadOf.get(`${channel}:${ts}`) ?? ts}`;
  }

  /** A record asked for once per {@link LOOKUP_TTL_MS}; a failed lookup is not kept. */
  private lookup<T>(method: string, id: string, execute: () => Promise<T>): Promise<T> {
    const key = `${method}:${id}`;
    const known = this.lookups.get(key);
    if (known && Date.now() - known.at < LOOKUP_TTL_MS) return known.value;
    const value = this.enqueue(method, execute);
    const entry = { at: Date.now(), value };
    this.lookups.delete(key);
    setBounded(this.lookups, key, entry, LOOKUP_LIMIT);
    value.catch(() => {
      if (this.lookups.get(key) === entry) this.lookups.delete(key);
    });
    return value;
  }

  /**
   * 사용자 ID로 사용자 이름 조회
   */
  async getUserName(userId: string): Promise<string> {
    try {
      const result = await this.lookup('users.info', userId, () => this.app.client.users.info({ user: userId }));
      return result.user?.real_name || result.user?.name || userId;
    } catch (error) {
      this.logger.warn('Failed to get user name', { userId, error });
      return userId;
    }
  }

  /**
   * 사용자 프로필 조회 (표시 이름 + 이메일)
   * 이메일 조회에는 Slack Bot Token의 users:read.email scope가 필요
   */
  async getUserProfile(userId: string): Promise<{
    displayName: string;
    email?: string;
  }> {
    try {
      const result = await this.lookup('users.info', userId, () => this.app.client.users.info({ user: userId }));
      const profile = (result.user as any)?.profile;
      return {
        displayName: profile?.display_name || (result.user as any)?.real_name || (result.user as any)?.name || userId,
        email: profile?.email,
      };
    } catch (error) {
      this.logger.warn('Failed to get user profile', { userId, error });
      return { displayName: userId };
    }
  }

  /**
   * 채널 ID로 채널 이름 조회
   * DM 채널은 'DM' 반환
   */
  async getChannelName(channelId: string): Promise<string> {
    try {
      if (channelId.startsWith('D')) {
        return 'DM';
      }
      const result = await this.lookup('conversations.info', channelId, () =>
        this.app.client.conversations.info({ channel: channelId }),
      );
      return `#${(result.channel as any)?.name || channelId}`;
    } catch (error) {
      this.logger.warn('Failed to get channel name', { channelId, error });
      return channelId;
    }
  }

  /**
   * 메시지 퍼머링크 조회
   */
  async getPermalink(channel: string, messageTs: string): Promise<string | null> {
    try {
      const result = await this.lookup('chat.getPermalink', `${channel}:${messageTs}`, () =>
        this.app.client.chat.getPermalink({
          channel,
          message_ts: messageTs,
        }),
      );
      return result.permalink || null;
    } catch (error) {
      this.logger.warn('Failed to get permalink', { channel, messageTs, error });
      return null;
    }
  }

  /**
   * Fetch a single message by channel and timestamp.
   */
  async getMessage(channel: string, ts: string): Promise<any | null> {
    try {
      const response = await this.enqueue('conversations.history', () =>
        this.app.client.conversations.history({
          channel,
          latest: ts,
          oldest: ts,
          inclusive: true,
          limit: 1,
        }),
      );
      const messages = (response.messages as any[]) || [];
      const exact = messages.find((message) => message?.ts === ts);
      return exact || messages[0] || null;
    } catch (error) {
      this.logger.warn('Failed to fetch message', { channel, ts, error });
      return null;
    }
  }

  /**
   * Report whether `threadTs` is still usable as a thread anchor.
   *
   * `chat.postMessage` does NOT validate `thread_ts`: given the ts of a message
   * that no longer exists it returns `ok: true` and posts the message as a plain
   * top-level channel message (verified against the live API on 2026-08-28 —
   * `message.thread_ts` comes back `null`). So an anchor that has died silently
   * turns every "thread reply" into a public channel post.
   *
   * `conversations.replies` is the matching predicate. Measured on the same run:
   *
   * | root state                      | conversations.replies | postMessage threads? |
   * |---------------------------------|-----------------------|----------------------|
   * | alive                           | ok                    | yes                  |
   * | deleted, replies survived       | ok (tombstone parent) | yes                  |
   * | deleted, no replies left        | `thread_not_found`    | NO — lands at root   |
   *
   * A parent deleted while replies remain leaves a `subtype: 'tombstone'`
   * placeholder that keeps threading intact, so `thread_not_found` maps exactly
   * onto the leaking case and nothing else.
   *
   * Three-valued on purpose: a transient Slack failure is `unknown`, never
   * `missing`. Callers may suppress output on `unknown`, but must not treat it
   * as proof that the thread is gone.
   */
  async getThreadRootState(channel: string, threadTs: string): Promise<'exists' | 'missing' | 'unknown'> {
    try {
      await this.enqueue('conversations.replies', () =>
        this.app.client.conversations.replies({ channel, ts: threadTs, limit: 1 }),
      );
      return 'exists';
    } catch (error) {
      const platformErrorCode = (error as any)?.data?.error;
      if (platformErrorCode === 'thread_not_found' || platformErrorCode === 'message_not_found') {
        return 'missing';
      }
      this.logger.warn('Could not determine thread root state', { channel, threadTs, error });
      return 'unknown';
    }
  }

  /**
   * Fetch a single message that lives inside a thread (a reply, or the root)
   * by paginating conversations.replies. Thread replies are NOT returned by
   * conversations.history, so getMessage() cannot find them — this method is
   * required for permalinks that point at a thread reply.
   */
  async getThreadMessage(channel: string, threadTs: string, ts: string): Promise<any | null> {
    let cursor: string | undefined;
    try {
      do {
        const response = await this.enqueue('conversations.replies', () =>
          this.app.client.conversations.replies({
            channel,
            ts: threadTs,
            limit: 200,
            cursor,
          }),
        );
        const messages = (response.messages as any[]) || [];
        const exact = messages.find((message) => message?.ts === ts);
        if (exact) {
          return exact;
        }
        const nextCursor = response.response_metadata?.next_cursor;
        cursor = nextCursor && nextCursor.length > 0 ? nextCursor : undefined;
      } while (cursor);
      return null;
    } catch (error) {
      this.logger.warn('Failed to fetch thread message', { channel, threadTs, ts, error });
      return null;
    }
  }

  /**
   * Fetch and cache the full auth context from Slack's auth.test API.
   */
  async getAuthContext(): Promise<SlackAuthContext> {
    if (!this.authContext) {
      const response = await this.enqueue('auth.test', () => this.app.client.auth.test());
      this.authContext = {
        userId: response.user_id as string,
        teamId: response.team_id as string,
        url: response.url as string,
        enterpriseId: (response as any).enterprise_id as string | undefined,
        botName: response.user as string | undefined,
      };
    }
    return this.authContext;
  }

  /**
   * 봇 사용자 ID 조회 (캐싱됨)
   */
  async getBotUserId(): Promise<string> {
    if (!this.botUserId) {
      try {
        const ctx = await this.getAuthContext();
        this.botUserId = ctx.userId;
      } catch (error) {
        this.logger.error('Failed to get bot user ID', error);
        this.botUserId = '';
      }
    }
    return this.botUserId;
  }

  /**
   * Open a DM channel with a user.
   * Trace: docs/turn-notification/trace.md, Scenario 2, Section 3b
   */
  async openDmChannel(userId: string): Promise<string> {
    const result = await this.enqueue('conversations.open', () =>
      this.app.client.conversations.open({ users: userId }),
    );
    const channelId = result.channel?.id;
    if (!channelId) {
      throw new Error(`Failed to open DM channel for user ${userId}`);
    }
    return channelId;
  }

  /**
   * 시스템 메시지 전송 (⚡ zap 리액션으로 모델 응답과 구분)
   * 프로그램에서 직접 보내는 메시지에 사용
   *
   * Thread-post notification comes from the delegated {@link postMessage} —
   * one message, one notification.
   */
  async postSystemMessage(
    channel: string,
    text: string,
    options?: MessageOptions,
  ): Promise<{ ts?: string; channel?: string }> {
    const result = await this.postMessage(channel, text, options);
    if (result.ts) {
      await this.addReaction(channel, result.ts, 'zap');
    }
    return result;
  }

  /**
   * 메시지 전송
   */
  async postMessage(
    channel: string,
    text: string,
    options?: MessageOptions,
  ): Promise<{ ts?: string; channel?: string; threadTs?: string; echoedMessage?: boolean }> {
    // Central rendered-empty guard (U11/A23) — runs BEFORE the API call so an
    // empty message is rejected, not posted. Attachment-only stays allowed.
    const payload: any = {
      channel,
      text: resolveRenderedMessageText(
        { text, blocks: options?.blocks, attachments: options?.attachments },
        'chat.postMessage',
      ),
      thread_ts: options?.threadTs,
      blocks: options?.blocks,
      attachments: options?.attachments,
    };

    if (typeof options?.unfurlLinks === 'boolean') {
      payload.unfurl_links = options.unfurlLinks;
    }
    if (typeof options?.unfurlMedia === 'boolean') {
      payload.unfurl_media = options.unfurlMedia;
    }

    // A reply is in its thread's lane; the messages that open threads in one channel are in one of their own.
    const lane = `${channel}:${options?.threadTs ?? ''}`;
    try {
      const result = await this.enqueue('chat.postMessage', () => this.app.client.chat.postMessage(payload), { lane });
      return this.completePost(channel, options?.threadTs, result);
    } catch (error) {
      // 2026-07-09 incident: an over-limit goal-status section (3000-char cap)
      // made chat.postMessage fail with `invalid_blocks`, the throw crashed
      // the command handler, and the raw command text got hijacked by
      // autogoal. Every caller supplies `text` as the notification fallback
      // for exactly this kind of degradation — so when the BLOCKS are the
      // problem, strip them and deliver the text instead of throwing.
      const platformErrorCode = (error as any)?.data?.error;
      if (platformErrorCode === 'invalid_blocks' && payload.blocks) {
        this.logger.warn('invalid_blocks — retrying with text-only fallback', { channel, error });
        const fallback = { ...payload };
        fallback.blocks = undefined;
        const result = await this.enqueue('chat.postMessage', () => this.app.client.chat.postMessage(fallback), {
          lane,
        });
        return this.completePost(channel, options?.threadTs, result);
      }
      this.logger.error('Failed to post message', { channel, error });
      throw error;
    }
  }

  /**
   * Shape a `chat.postMessage` result and announce it if it landed in a thread.
   *
   * `threadTs` is what Slack ACTUALLY threaded the message under, which is not
   * always what we asked for: a dead `thread_ts` is silently dropped and the
   * message becomes a top-level channel post. Surfacing it lets callers detect
   * that and undo it (see getThreadRootState() for the measured behaviour), and
   * it is also the ONLY honest anchor for the notification — reporting the
   * requested thread would tell the panel to re-anchor inside a thread that did
   * not receive the message.
   */
  private completePost(
    channel: string,
    requestedThreadTs: string | undefined,
    result: { ts?: string; channel?: string; message?: unknown },
  ): { ts?: string; channel?: string; threadTs?: string; echoedMessage?: boolean } {
    const threadTs = (result.message as any)?.thread_ts as string | undefined;
    const anchor = result.message ? threadTs : requestedThreadTs;
    if (anchor && result.ts) {
      this.notifyThreadPost({ channel: result.channel ?? channel, threadTs: anchor, ts: result.ts, kind: 'post' });
    }
    return {
      ts: result.ts,
      channel: result.channel,
      threadTs,
      echoedMessage: !!result.message,
    };
  }

  /**
   * 메시지 업데이트
   */
  async updateMessage(
    channel: string,
    ts: string,
    text: string,
    blocks?: any[],
    attachments?: any[],
    options?: UpdateMessageOptions,
  ): Promise<void> {
    // Same central guard as postMessage, resolved outside the try so a
    // rendered-empty rejection is not mislabeled as a Slack API failure.
    const resolvedText = resolveRenderedMessageText({ text, blocks, attachments }, 'chat.update');

    try {
      const payload: any = {
        channel,
        ts,
        text: resolvedText,
        blocks,
        attachments,
      };

      if (typeof options?.unfurlLinks === 'boolean') {
        payload.unfurl_links = options.unfurlLinks;
      }
      if (typeof options?.unfurlMedia === 'boolean') {
        payload.unfurl_media = options.unfurlMedia;
      }

      // An edit still waiting is pointless once a newer one of the same message is asked for.
      await this.enqueue('chat.update', () => this.app.client.chat.update(payload), {
        lane: this.laneOfMessage(channel, ts),
        latest: `update:${channel}:${ts}`,
      });
    } catch (error) {
      this.logger.warn('Failed to update message', { channel, ts, error });
      throw error;
    }
  }

  /**
   * 메시지 삭제 (봇이 보낸 메시지만 삭제 가능)
   */
  async deleteMessage(channel: string, ts: string): Promise<void> {
    try {
      await this.enqueue('chat.delete', () => this.app.client.chat.delete({ channel, ts }), {
        lane: this.laneOfMessage(channel, ts),
      });
    } catch (error) {
      this.logger.warn('Failed to delete message', { channel, ts, error });
      throw error;
    }
  }

  /**
   * Delete bot-authored messages within a thread (keeps the root message).
   *
   * Two-phase: first enumerate ALL bot-authored target messages (so the total
   * count is known up front), then delete them one by one. `onProgress` is
   * invoked after each successful delete with `{ deleted, total }` so callers
   * can render progress for long-running bulk deletes.
   *
   * @returns `{ total, deleted }` — total targets found and how many were deleted.
   */
  async deleteThreadBotMessages(
    channel: string,
    threadTs: string,
    options?: {
      excludeTs?: string[];
      onProgress?: (progress: { deleted: number; total: number }) => unknown;
    },
  ): Promise<{ total: number; deleted: number }> {
    const excludeTs = new Set(options?.excludeTs || []);
    const onProgress = options?.onProgress;
    const botUserId = await this.getBotUserId();

    // Phase 1: enumerate all target message timestamps (total known up front)
    const targets: string[] = [];
    let cursor: string | undefined;
    try {
      do {
        const response = await this.enqueue('conversations.replies', () =>
          this.app.client.conversations.replies({
            channel,
            ts: threadTs,
            limit: 200,
            cursor,
          }),
        );

        const messages = (response.messages as any[]) || [];
        for (const message of messages) {
          const messageTs = message?.ts as string | undefined;
          if (!messageTs || messageTs === threadTs || excludeTs.has(messageTs)) {
            continue;
          }
          if (message?.user !== botUserId) {
            continue;
          }
          targets.push(messageTs);
        }

        const nextCursor = response.response_metadata?.next_cursor;
        cursor = nextCursor && nextCursor.length > 0 ? nextCursor : undefined;
      } while (cursor);
    } catch (error) {
      this.logger.warn('Failed to enumerate bot messages in thread', { channel, threadTs, error });
    }

    const total = targets.length;
    let deleted = 0;

    // Emit an initial progress event so callers can show the total immediately.
    if (onProgress) {
      try {
        await onProgress({ deleted, total });
      } catch (error) {
        this.logger.debug('onProgress callback failed', { channel, threadTs, error });
      }
    }

    // Phase 2: delete each target, reporting progress as we go.
    for (const messageTs of targets) {
      try {
        await this.deleteMessage(channel, messageTs);
        deleted += 1;
      } catch (error) {
        this.logger.debug('Failed to delete thread message', { channel, messageTs, error });
      }
      if (onProgress) {
        try {
          await onProgress({ deleted, total });
        } catch (error) {
          this.logger.debug('onProgress callback failed', { channel, threadTs, error });
        }
      }
    }

    return { total, deleted };
  }

  /**
   * 임시 메시지 전송 (특정 사용자에게만 보임)
   */
  async postEphemeral(
    channel: string,
    user: string,
    text: string,
    threadTs?: string,
    blocks?: any[],
  ): Promise<{ ts?: string }> {
    try {
      const result = await this.enqueue(
        'chat.postEphemeral',
        () =>
          this.app.client.chat.postEphemeral({
            channel,
            user,
            text,
            thread_ts: threadTs,
            blocks,
          }),
        { lane: `${channel}:${threadTs ?? ''}` },
      );
      return { ts: (result as any).message_ts || (result as any).ts };
    } catch (error) {
      this.logger.warn('Failed to post ephemeral message', { channel, user, error });
      throw error;
    }
  }

  /**
   * 리액션 추가
   * @returns true if successful or already exists, false on actual failure
   */
  async addReaction(channel: string, ts: string, emoji: string, options?: EnqueueOptions): Promise<boolean> {
    return (await this.addReactionResult(channel, ts, emoji, options)).ok;
  }

  /**
   * {@link addReaction} with the Slack error CODE kept.
   *
   * The boolean form cannot answer "why", and one caller has to: a queue-control
   * reaction whose custom emoji is not installed in the workspace comes back as
   * `invalid_name`, and that is the one failure with a repair (fall back to a
   * standard emoji, 09 §2.3). Every other failure is still just a failure.
   *
   * One code path, two shapes — the boolean form delegates here, so a caller
   * that does not care about the code cannot drift from one that does.
   *
   * `options.priority` is for the reactions a human is waiting on — the queue
   * controls, which are useless once the turn they control has moved on.
   */
  async addReactionResult(
    channel: string,
    ts: string,
    emoji: string,
    options?: EnqueueOptions,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.enqueue(
        'reactions.add',
        () =>
          this.app.client.reactions.add({
            channel,
            timestamp: ts,
            name: emoji,
          }),
        { lane: `reactions:${channel}:${ts}`, priority: options?.priority === true },
      );
      return { ok: true };
    } catch (error: any) {
      const code = typeof error?.data?.error === 'string' ? error.data.error : undefined;
      // 이미 추가된 리액션은 성공으로 간주
      if (code === 'already_reacted') {
        return { ok: true };
      }
      this.logger.warn('Failed to add reaction', { channel, ts, emoji, error });
      return { ok: false, error: code };
    }
  }

  /**
   * 리액션 제거
   */
  async removeReaction(channel: string, ts: string, emoji: string, options?: EnqueueOptions): Promise<void> {
    await this.removeReactionResult(channel, ts, emoji, options);
  }

  /**
   * {@link removeReaction} with the Slack error CODE kept.
   *
   * The `void` form cannot answer "is it gone?", and one caller has to know:
   * the queue's reaction surface adds the NEW state only after the old one came
   * down, so a swallowed removal failure would leave a message showing two
   * states at once with nothing to reconcile it. `no_reaction` comes back as
   * the code it is — the caller reads that one as success, because the reaction
   * not being there IS the state it asked for.
   */
  async removeReactionResult(
    channel: string,
    ts: string,
    emoji: string,
    options?: EnqueueOptions,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.enqueue(
        'reactions.remove',
        () =>
          this.app.client.reactions.remove({
            channel,
            timestamp: ts,
            name: emoji,
          }),
        { lane: `reactions:${channel}:${ts}`, priority: options?.priority === true },
      );
      return { ok: true };
    } catch (error: any) {
      const code = typeof error?.data?.error === 'string' ? error.data.error : undefined;
      // 존재하지 않는 리액션 에러는 무시
      if (code !== 'no_reaction') {
        this.logger.debug('Failed to remove reaction (might not exist)', { channel, ts, emoji });
      }
      return { ok: false, error: code };
    }
  }

  /**
   * 채널 정보 조회
   */
  async getChannelInfo(channelId: string): Promise<any> {
    try {
      const result = await this.lookup('conversations.info', channelId, () =>
        this.app.client.conversations.info({ channel: channelId }),
      );
      return result.channel;
    } catch (error) {
      this.logger.warn('Failed to get channel info', { channelId, error });
      return null;
    }
  }

  /**
   * Map turn-owned loading intent to Slack's agent session lifecycle.
   * Empty legacy loading text does not clear an agent session's processing state.
   */
  async setAssistantStatus(channelId: string, threadTs: string, status: string): Promise<void> {
    const key = `status:${channelId}:${threadTs}`;
    await this.enqueue(
      'agents.sessions.setStatus',
      () =>
        this.app.client.apiCall('agents.sessions.setStatus', {
          channel_id: channelId,
          thread_ts: threadTs,
          status: status === '' ? 'active' : 'processing',
        }),
      { lane: key, latest: key },
    );
  }

  /**
   * Assistant thread title 설정 (DM 히스토리용)
   */
  async setAssistantTitle(channelId: string, threadTs: string, title: string): Promise<void> {
    const key = `title:${channelId}:${threadTs}`;
    await this.enqueue(
      'assistant.threads.setTitle',
      () =>
        this.app.client.assistant.threads.setTitle({
          channel_id: channelId,
          thread_ts: threadTs,
          title,
        }),
      { lane: key, latest: key },
    );
  }

  /**
   * 모달 열기
   */
  async openModal(triggerId: string, view: any): Promise<void> {
    try {
      // Slack takes a trigger id for three seconds.
      await this.enqueue(
        'views.open',
        () =>
          this.app.client.views.open({
            trigger_id: triggerId,
            view,
          }),
        { priority: true },
      );
    } catch (error) {
      this.logger.error('Failed to open modal', { triggerId, error });
      throw error;
    }
  }
}
