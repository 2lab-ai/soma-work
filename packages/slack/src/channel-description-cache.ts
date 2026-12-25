/**
 * ChannelDescriptionCache — In-memory cache for Slack channel descriptions.
 * Used for system prompt injection (Feature 3) and channel registry (Feature 4).
 */

import { Logger } from '@soma/common/logger';
import { SharedLookup } from './shared-lookup';

const logger = new Logger('ChannelDescriptionCache');

interface CachedDescription {
  /** Which question to Slack this answers ({@link nextQuestion}). */
  question: number;
  description: string;
  purpose: string;
  topic: string;
  fetchedAt: number;
}

const cache = new Map<string, CachedDescription>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const MAX_DESCRIPTION_LENGTH = 500;

type SlackClient = {
  conversations: {
    info: (params: { channel: string }) => Promise<{
      channel?: {
        purpose?: { value?: string };
        topic?: { value?: string };
        name?: string;
      };
    }>;
  };
};

const asking = new SharedLookup<string>();

let questions = 0;
/** Questions about channels are numbered as they are asked: an answer to an older one never replaces a newer one's. */
export function nextQuestion(): number {
  return ++questions;
}

/**
 * Get channel description with caching.
 * Returns combined purpose + topic, or empty string for DMs.
 *
 * A known description is answered at once; one older than {@link CACHE_TTL} is
 * looked up again for whoever asks next — a turn never waits for a text that
 * changes a few times a year.
 */
export async function getChannelDescription(client: SlackClient, channelId: string): Promise<string> {
  // Skip DM channels
  if (channelId.startsWith('D')) return '';

  const cached = cache.get(channelId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached.description;
  const fresh = asking.ask(channelId, () => fetchDescription(client, channelId));
  return cached ? cached.description : fresh;
}

/**
 * Keep what is known of a channel's purpose and topic: the next turn there asks Slack nothing. Returns the description.
 * `question`: the one this answers; without it, what the caller knows now.
 */
export function noteChannelDescription(
  channelId: string,
  purpose: string,
  topic: string,
  question: number = nextQuestion(),
): string {
  const known = cache.get(channelId);
  if (known && known.question > question) return known.description;

  // Combine purpose and topic
  const parts: string[] = [];
  if (purpose) parts.push(purpose);
  if (topic && topic !== purpose) parts.push(topic);

  // Truncate and sanitize
  const description = sanitize(parts.join('\n').trim()).substring(0, MAX_DESCRIPTION_LENGTH);

  cache.set(channelId, { question, description, purpose, topic, fetchedAt: Date.now() });
  return description;
}

/** Never rejects: a channel that cannot be read has no description. */
async function fetchDescription(client: SlackClient, channelId: string): Promise<string> {
  const question = nextQuestion();
  try {
    const { channel } = await client.conversations.info({ channel: channelId });
    return noteChannelDescription(channelId, channel?.purpose?.value || '', channel?.topic?.value || '', question);
  } catch (error) {
    logger.debug('Failed to fetch channel description', {
      channelId,
      error: (error as Error).message,
    });
    return cache.get(channelId)?.description ?? ''; // a scan or a join may have told it meanwhile
  }
}

/**
 * Strip XML-like tags to prevent prompt injection, but preserve Slack link syntax.
 * Slack links: <https://...>, <@U123>, <#C123|name>
 */
function sanitize(text: string): string {
  // Preserve Slack-formatted links/mentions, strip everything else that looks like XML tags
  return text.replace(/<(\/?)([^>]+)>/g, (_match, slash, content) => {
    // Preserve Slack links (http/https URLs)
    if (content.startsWith('http://') || content.startsWith('https://')) return _match;
    // Preserve Slack user mentions (<@U123>)
    if (content.startsWith('@')) return _match;
    // Preserve Slack channel references (<#C123|name>)
    if (content.startsWith('#')) return _match;
    // Strip everything else (XML/HTML tags, prompt injection attempts)
    return '';
  });
}

/**
 * Invalidate cache for a specific channel.
 */
export function invalidateChannelCache(channelId: string): void {
  cache.delete(channelId);
}
