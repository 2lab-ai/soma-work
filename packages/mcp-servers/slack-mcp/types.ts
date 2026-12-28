/**
 * Slack MCP Server — shared types
 */

export interface SlackMcpContext {
  channel: string;
  threadTs: string;
  mentionTs: string;
  /** Original thread channel before bot-initiated thread migration */
  sourceChannel?: string;
  /** Original thread ts before bot-initiated thread migration */
  sourceThreadTs?: string;
}

/**
 * How a message of the model's reaches its thread: the host's one sender (`@soma/slack/thread-output`, .prd/49 §3).
 * Rejects when nothing was posted; `error` when the first part is there and a later one is not.
 */
export interface ThreadOutputPort {
  send(message: {
    channel: string;
    threadTs: string;
    markdown: string;
    signal?: AbortSignal;
  }): Promise<{ ts?: string; overflowTs: string[]; error?: unknown }>;
}

/** What the bot's process gives this server beside its settings (one instance per turn). */
export interface SlackMcpHost {
  threadOutput?: ThreadOutputPort;
  /** A file or a link this server put in a thread by itself landed: the host keeps the turn's answer below it. */
  onPosted?: (channel: string, threadTs: string) => void;
}

export interface ThreadMessage {
  ts: string;
  user: string;
  user_name: string;
  text: string;
  timestamp: string;
  files: ThreadFile[];
  reactions: { name: string; count: number }[];
  is_bot: boolean;
  subtype: string | null;
}

export interface ThreadFile {
  id: string;
  name: string;
  mimetype: string;
  url_private_download?: string;
  size: number;
  thumb_360?: string;
  is_image?: boolean;
  image_note?: string;
  is_media?: boolean;
  media_note?: string;
}

export interface GetThreadMessagesResult {
  thread_ts: string;
  channel: string;
  total_count: number;
  offset: number;
  returned: number;
  messages: ThreadMessage[];
  has_more: boolean;
}
