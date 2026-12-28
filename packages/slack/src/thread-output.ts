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
import { displayLaneOf, threadLane } from './ordered-slack-api';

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

/** The words of a layout, for a part Slack refused the layout of: its text, without its shape. */
function wordsOf(node: any): string {
  if (typeof node?.text === 'string') return node.text;
  if (typeof node?.text?.text === 'string') return node.text.text;
  if (Array.isArray(node?.rows)) return node.rows.map((row: any[]) => row.map(wordsOf).join(' | ')).join('\n');
  if (Array.isArray(node?.elements)) {
    const inline = /^rich_text_(section|quote|preformatted)$/.test(String(node.type));
    return node.elements.map(wordsOf).join(inline ? '' : '\n');
  }
  return typeof node?.url === 'string' ? node.url : '';
}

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
  if (blocks.length === 0) return { ts: (await post({ text: tag + fallbackText }))?.ts, overflowTs: [] };

  /** With its layout — or, when Slack refuses that, as the same words without it. */
  const say = async (part: SlackBlock[], text: string, plain: () => string) => {
    try {
      return (await post({ text, blocks: part }))?.ts;
    } catch (error) {
      if (!layoutRefused(error)) throw error;
      logger.warn('Slack refused the layout — saying it as plain text', { error, blocks: part.length });
      return (await post({ text: plain() }))?.ts;
    }
  };

  const whole = () => tag + MessageFormatter.formatMessage(markdown, true);
  // Nothing of it is there yet: a refused first part is said as the whole text, and that is all of it.
  let refused = false;
  const ts = await say(blocks, tag + fallbackText, () => {
    refused = true;
    return whole();
  });
  const sent: SentMarkdown = { ts, overflowTs: [] };
  if (refused) return sent;
  for (const part of overflow) {
    try {
      const next = await say(part, '_(continued)_', () => part.map(wordsOf).join('\n'));
      if (next) sent.overflowTs.push(next);
    } catch (error) {
      return { ...sent, error };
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
    send({ channel, threadTs, markdown, conversationId, signal }) {
      // One piece of work in the thread's line, all parts of it: nothing else lands between two parts, and a turn's
      // stream takes no words between this message and the mark that it stands below them now.
      return displayLaneOf(slackApi).run(threadLane(channel, threadTs), 'thread output', async () => {
        let landed = false;
        const sent = await sendMarkdown(async ({ text, blocks }) => {
          if (signal?.aborted) throw new Error('The call was cancelled');
          const posted = await slackApi.postMessage(channel, text, { threadTs, ...(blocks ? { blocks } : {}) });
          if (!posted.ts) throw new Error('Slack accepted the message but returned no message ts');
          if (!landed) noteLanded(channel, threadTs);
          landed = true;
          return posted;
        }, markdown);
        if (conversationId) tell('onSaid', () => listeners.onSaid?.(conversationId, markdown));
        return sent;
      });
    },
  };
}
