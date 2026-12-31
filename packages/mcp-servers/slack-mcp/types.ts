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
  /** #1584 — set on a cron job's turn only: with it the channel tools are offered. */
  output?: JobOutput;
}

/** #1584 — a cron job's turn, its owner speaking: the channels that owner declared on the job (may be none yet). */
export interface JobOutput {
  job: string;
  owner: string;
  channels: string[];
}

/** How anything of the model's reaches its thread: the host's one way there (`@soma/slack/thread-output`, .prd/49 §3). */
export interface ThreadOutputPort {
  /** Rejects when nothing was posted; `error` when the first part is there and a later one is not. */
  send(message: {
    channel: string;
    threadTs: string;
    markdown: string;
    signal?: AbortSignal;
  }): Promise<{ ts?: string; overflowTs: string[]; error?: unknown }>;
  /** A file or a link: `work` puts it there when its place in the thread's line comes, and says so at once. */
  place<T>(channel: string, threadTs: string, work: (landed: () => void) => Promise<T>): Promise<T>;
}

/** What the bot's process gives this server beside its settings (one instance per turn). */
export interface SlackMcpHost {
  threadOutput?: ThreadOutputPort;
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
