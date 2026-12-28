/**
 * Thread output — the one way what the model says reaches its Slack thread (.prd/49 §3, D7).
 *
 * Two things speak for the model: the turn (its answer, `stream-processor`) and the message tool (`send_thread_message`,
 * slack-mcp). Both hand their Markdown to {@link sendMarkdown}: one conversion to Block Kit, one way to split what one
 * message cannot hold, one answer when Slack refuses the layout. The caller brings the post itself — the turn's `say`,
 * or the host's Slack client ({@link createThreadOutput}) — and with it the thread's order.
 */

import { Logger } from '@soma/common/logger';
import { markdownToBlocks, type SlackBlock } from './formatters/markdown-to-blocks';
import { MessageFormatter } from './message-formatter';

const logger = new Logger('ThreadOutput');

/** Post one message in the thread; answers its ts. */
export type ThreadPost = (message: { text: string; blocks?: SlackBlock[] }) => Promise<{ ts?: string } | undefined>;

export interface SentMarkdown {
  /** The (first) message. */
  ts?: string;
  /** The messages after it, when one could not hold the text. */
  overflowTs: string[];
  /** The first part is in the thread and a later one is not: why. The caller decides what that means to its reader. */
  error?: unknown;
}

/** Slack looked at the blocks and refused them: the same text without them may still go. */
const LAYOUT_REFUSED = new Set([
  'invalid_blocks',
  'invalid_attachments',
  'too_many_blocks',
  'invalid_blocks_format',
  'msg_blocks_too_long',
]);

const layoutRefused = (error: unknown): boolean =>
  LAYOUT_REFUSED.has(String((error as { data?: { error?: unknown } } | undefined)?.data?.error ?? ''));

/**
 * Say `markdown` in the thread `post` writes to. Rejects when nothing of it was posted; once the first message is there
 * a later part's failure is in `error`, so nobody says the whole again.
 */
export async function sendMarkdown(
  post: ThreadPost,
  markdown: string,
  options: { tag?: string } = {},
): Promise<SentMarkdown> {
  const tag = options.tag ?? '';
  const { blocks, fallbackText, overflow } = markdownToBlocks(markdown);
  // The whole text without a layout: when there is no layout, and when Slack refuses the one there is.
  const plain = () => post({ text: tag + MessageFormatter.formatMessage(markdown, true) });

  if (blocks.length === 0) return { ts: (await post({ text: tag + fallbackText }))?.ts, overflowTs: [] };

  let first: { ts?: string } | undefined;
  try {
    first = await post({ text: tag + fallbackText, blocks });
  } catch (error) {
    if (!layoutRefused(error)) throw error;
    logger.warn('Slack refused the layout — saying it as plain text', { error, blocks: blocks.length });
    return { ts: (await plain())?.ts, overflowTs: [] };
  }

  const sent: SentMarkdown = { ts: first?.ts, overflowTs: [] };
  for (const part of overflow) {
    try {
      const next = await post({ text: '_(continued)_', blocks: part });
      if (next?.ts) sent.overflowTs.push(next.ts);
    } catch (error) {
      if (!layoutRefused(error)) return { ...sent, error };
      // A later part's layout refused: the whole text once more, plain — repeated words beat missing ones.
      logger.warn('Slack refused a later part — saying the whole as plain text', { error, blocks: part.length });
      try {
        const next = await plain();
        if (next?.ts) sent.overflowTs.push(next.ts);
      } catch (again) {
        return { ...sent, error: again };
      }
      break;
    }
  }
  return sent;
}

/** One message the model chose to send (the message tool), addressed by the host. */
export interface ThreadMessage {
  channel: string;
  threadTs: string;
  markdown: string;
  /** The conversation it is said in, when the thread is that conversation's own. */
  conversationId?: string;
  /** The call that asked for it: once over, nothing more of it is posted. */
  signal?: AbortSignal;
}

/** What the message tool is given instead of a Slack client of its own (D8). */
export interface ThreadOutput {
  send(message: ThreadMessage): Promise<SentMarkdown>;
  /** Something else the model sent (a file, a link) landed in the thread. */
  noteLanded(channel: string, threadTs: string): void;
}

/** The host's Slack client, as far as a post needs it: it keeps the thread's order and announces what lands there. */
export interface ThreadOutputApi {
  postMessage(
    channel: string,
    text: string,
    options?: { threadTs?: string; blocks?: SlackBlock[] },
  ): Promise<{ ts?: string }>;
}

export interface ThreadOutputListeners {
  /** Anything of the model's own landed below what the thread showed. Heard before the sender hears. */
  onLanded?: (channel: string, threadTs: string) => void;
  /** The model said something in a conversation's own thread. */
  onSaid?: (conversationId: string, markdown: string) => void;
}

/** The host's thread output. */
export function createThreadOutput(slackApi: ThreadOutputApi, listeners: ThreadOutputListeners = {}): ThreadOutput {
  /** The message is in the thread already: a listener's fault is not its sender's. */
  const tell = (what: string, run: () => void) => {
    try {
      run();
    } catch (error) {
      logger.warn('a thread output listener threw', { what, error });
    }
  };
  const noteLanded = (channel: string, threadTs: string) =>
    tell('onLanded', () => listeners.onLanded?.(channel, threadTs));
  return {
    noteLanded,
    async send(message) {
      const { channel, threadTs, markdown, conversationId, signal } = message;
      const sent = await sendMarkdown(async ({ text, blocks }) => {
        if (signal?.aborted) throw new Error('The call was cancelled');
        return slackApi.postMessage(channel, text, { threadTs, ...(blocks ? { blocks } : {}) });
      }, markdown);
      noteLanded(channel, threadTs);
      if (conversationId) tell('onSaid', () => listeners.onSaid?.(conversationId, markdown));
      return sent;
    },
  };
}
