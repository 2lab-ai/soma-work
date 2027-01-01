/**
 * Slack MCP Server
 *
 * Provides Slack thread tools for Claude: read messages, download files,
 * and upload files/media to the current thread.
 *
 * Tools:
 *   - get_thread_messages: Fetch messages from the thread (array mode or legacy mode)
 *   - download_thread_file: Download a file attachment from the thread
 *   - send_thread_message: Say something in the thread — the host posts it (`SlackMcpHost.threadOutput`)
 *   - send_file: Upload a file to the current Slack thread
 *   - send_media: Upload media (image/audio/video) to the current Slack thread
 *   - send_link: Post a URL the session serves or published to the current Slack thread
 *   - get_channel_messages, post_channel_message, update_channel_message, and channel + thread_ts on send_file /
 *     send_media: a cron job's turn only, in the channels its owner declared on the job (#1584, `helpers/output-channel.ts`)
 *
 * What send_file / send_media / send_link send is recorded by the daemon as the
 * session's artifacts (the dashboard's 산출물) — src/conversation/artifact-capture.ts.
 *
 * Settings (from McpConfigBuilder; one server per turn, in the bot's process):
 *   - SLACK_BOT_TOKEN: Bot token for Slack API calls
 *   - SLACK_MCP_CONTEXT: JSON { channel, threadTs, mentionTs, output? }
 *   - SOMA_ARTIFACT_INDEX: the session's artifact index (read only) — an upload's version (#1074)
 *   - SOMA_DISPLAY_LANG: `ko` | `en` — the language of the version line in an upload's comment
 *   - SOMA_DOWNLOAD_DIR: where download_thread_file saves (the speaker's uploads directory); else the OS temp dir
 *   - SOMA_UPLOAD_ROOTS: JSON array of the roots a non-admin session may upload from (send_file, send_media)
 *   - SOMA_UPLOAD_EXTRA_ROOTS: JSON array of roots an admin may upload from beside /tmp (its uploads directory)
 */

import { ErrorCode, retryPolicies, WebClient, type WebClientOptions } from '@slack/web-api';
import { SLACK_CLIENT_OPTIONS } from '@soma/common/slack-client-options';
import type {
  McpServerEnv,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from '@soma/process-shared/mcp/base-mcp-server.js';
import { BaseMcpServer } from '@soma/process-shared/mcp/base-mcp-server.js';
import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs/promises';

import * as os from 'os';
import * as path from 'path';
import {
  commentWithVersion,
  planUploadVersion,
  type UploadVersion,
  UploadVersions,
  uploadKey,
  type VersionLang,
  versionFields,
} from './helpers/artifact-version.js';
import { pruneOldDownloads } from './helpers/downloads.js';
import {
  ALLOWED_MEDIA_EXTENSIONS,
  getMediaType,
  isImageFile,
  isMediaFile,
  isNonVisualMedia,
  validateFilePath,
} from './helpers/file-validator.js';
import { type LinkClient, postLink, validateLinkUrl } from './helpers/link.js';
import { formatSingleMessage } from './helpers/message-formatter.js';
import {
  OutputChannels,
  type PostChannelArgs,
  type ReadChannelArgs,
  type UpdateChannelArgs,
} from './helpers/output-channel.js';
import { fetchMessagesAfter, fetchMessagesBefore, fetchThreadSlice, getTotalCount } from './helpers/thread-fetcher.js';
import { saveBody, type Upload, uploadFile } from './helpers/transfer.js';
import type { GetThreadMessagesResult, JobOutput, SlackMcpContext, SlackMcpHost, ThreadOutputPort } from './types.js';

// ── Constants ────────────────────────────────────────────

/** Allowed Slack file URL hosts — prevents token exfiltration to attacker-controlled domains */
const ALLOWED_FILE_HOSTS = new Set(['files.slack.com', 'files-pri.slack.com', 'files-tmb.slack.com']);

/** The signal of the call that runs: a request it sent to Slack ends with it, not with the answer. */
const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

/** `raw` as a JSON array of absolute paths; undefined when unset. A value that is set but not one closes. */
function rootsFrom(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  try {
    const roots: unknown = JSON.parse(raw);
    if (
      Array.isArray(roots) &&
      roots.length > 0 &&
      roots.every((r) => typeof r === 'string' && r.length > 0 && path.isAbsolute(r))
    ) {
      return roots as string[];
    }
  } catch {
    // Falls through: closed.
  }
  return ['/nonexistent-upload-root'];
}

/**
 * The roots of an upload: SOMA_UPLOAD_ROOTS (a non-admin: only these, strictly) and SOMA_UPLOAD_EXTRA_ROOTS (an
 * admin: the uploads directory beside /tmp). A value that is set but malformed closes uploads rather than opening
 * them.
 */
function uploadRoots(env: McpServerEnv): { own: string[]; extra: string[] } {
  return { own: rootsFrom(env.SOMA_UPLOAD_ROOTS) ?? [], extra: rootsFrom(env.SOMA_UPLOAD_EXTRA_ROOTS) ?? [] };
}

/** #1074 — how an upload becomes a new version of an earlier one. */
const ARTIFACT_KEY_NOTE = [
  'Versions: an upload with the same artifact_key — or, without one, the same file name apart from its time stamp —',
  'is the next version of that artifact. The comment and the reply say the version and whether it changed since the',
  'previous one ("no changes" when the content is identical). Give a revision the same key; give a different document a',
  'different one.',
].join(' ');
const ARTIFACT_KEY_PARAM =
  'Optional. Names the artifact this file is a version of (e.g. "weekly-report", "pr-1074-body"). The same key = the next version of it.';

/** Slack cuts a longer text off without a word. */
const MAX_TEXT = 40_000;
/** What that is in a file at most: UTF-8 takes three bytes for one of the characters Slack counts (four for a pair). */
export const MAX_TEXT_FILE_BYTES = MAX_TEXT * 3;
const TEXT_TOO_LONG = `text_file is too long for one message (${MAX_TEXT} characters): post its first part, then the others under it (thread_ts), or the whole file with send_file.`;

/** The text of a file, which is UTF-8: another encoding would be posted with its characters replaced. */
function utf8Text(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('text_file is not UTF-8 text: write it as UTF-8 first');
  }
}

const BLOCKS_NOTE = 'Block Kit blocks that only show something (max 50): no buttons, no inputs';

/** #1584 — where else an upload of a cron job's turn may go. */
const UPLOAD_TARGET = {
  channel: {
    type: 'string',
    description:
      "One of this cron job's output channels: the file goes there instead of your own thread. Needs thread_ts.",
  },
  thread_ts: {
    type: 'string',
    description: 'With channel: the ts of the message this bot posted there (post_channel_message returned it).',
  },
};

interface UploadTarget {
  channel: string;
  threadTs: string;
  /** #1584 — an output channel: puts the file there, once, if the job may still use the channel by then. */
  shareThere?: <T>(share: () => Promise<T>) => Promise<T>;
}

// ── Server ───────────────────────────────────────────────

export type { JobOutput, SlackMcpContext, SlackMcpHost, ThreadOutputPort } from './types.js';

export class SlackMcpServer extends BaseMcpServer {
  /** #1074 — one upload of a key at a time, and the versions this server sent before the daemon records them. */
  private readonly uploadVersions = new UploadVersions();
  private slack: WebClient;
  /** Sends a request once, never again by itself (`OutputChannels.post`). */
  private poster: WebClient;
  private token: string;
  private context: SlackMcpContext;
  private readonly threadOutput: ThreadOutputPort | undefined;
  /** #1584 — what the cron job whose work this turn does may do now; undefined on any other turn. */
  private readonly jobOutput: SlackMcpHost['jobOutput'];
  private readonly names = new Map<string, string>();
  private readonly filesThere = new Set<string>();

  constructor(env: McpServerEnv, host: SlackMcpHost = {}) {
    super('slack-mcp', env, '4.0.0');
    this.threadOutput = host.threadOutput;
    this.jobOutput = host.jobOutput;

    const token = this.env.SLACK_BOT_TOKEN;
    if (!token) {
      throw new Error('SLACK_BOT_TOKEN is required');
    }

    const contextStr = this.env.SLACK_MCP_CONTEXT;
    if (!contextStr) {
      throw new Error('SLACK_MCP_CONTEXT is required');
    }

    const requestInterceptor: WebClientOptions['requestInterceptor'] = (request) => {
      const signal = callSignal.getStore();
      // The client tries again after any error but a TypeError: a call that is over must not go on for minutes.
      if (signal?.aborted) throw new TypeError('The call was cancelled');
      return Object.assign(request, { signal });
    };
    this.slack = new WebClient(token, {
      ...SLACK_CLIENT_OPTIONS,
      retryConfig: retryPolicies.fiveRetriesInFiveMinutes,
      requestInterceptor,
    });
    this.poster = new WebClient(token, {
      ...SLACK_CLIENT_OPTIONS,
      retryConfig: { retries: 0 },
      // A rate limit is a plain no, told apart from an answer that did not come.
      rejectRateLimitedCalls: true,
      requestInterceptor,
    });
    this.token = token;
    try {
      this.context = JSON.parse(contextStr);
    } catch (err) {
      throw new Error(
        `Failed to parse SLACK_MCP_CONTEXT: ${(err as Error).message}. Raw: ${contextStr.substring(0, 200)}`,
      );
    }

    if (!this.context.channel || !this.context.threadTs) {
      throw new Error('SLACK_MCP_CONTEXT must contain channel and threadTs');
    }
    if (!this.context.mentionTs) {
      this.context.mentionTs = this.context.threadTs;
    }
  }

  defineTools(): ToolDefinition[] {
    const uploadTarget = this.jobOutput ? UPLOAD_TARGET : {};
    return [
      {
        name: 'get_thread_messages',
        description: [
          'Fetch messages from a Slack thread as an ordered array.',
          'Thread is 0-indexed: index 0 = root message, index 1 = first reply, etc.',
          'Returns total_count so you can compute offsets (e.g., last 5: offset=total_count-5).',
          '',
          `Work thread: channel=${this.context.channel}, thread_ts=${this.context.threadTs}`,
          ...(this.context.sourceThreadTs
            ? [
                `Source thread: channel=${this.context.sourceChannel || this.context.channel}, thread_ts=${this.context.sourceThreadTs}`,
              ]
            : []),
          `The mention that triggered this session: ts=${this.context.mentionTs}`,
          '',
          'Thread selection (thread param):',
          '- "work" (default): current work thread where this session runs',
          '- "source": original thread where the mention occurred (before thread migration)',
          '',
          'Array mode (default):',
          '- get_thread_messages({ offset: 0, limit: 1 })  -> root message only',
          '- get_thread_messages({ thread: "source", offset: 0, limit: 20 }) -> source thread messages',
          '',
          'Legacy mode (backward compat):',
          '- get_thread_messages({ before: 20, after: 0 }) -> 20 messages before the mention',
        ].join('\n'),
        inputSchema: {
          type: 'object' as const,
          properties: {
            thread: {
              type: 'string',
              description: 'Which thread to read: "work" (default) or "source" (original thread before migration)',
            },
            offset: {
              type: 'number',
              description: 'Array mode: 0-based index to start from (0=root, 1=first reply). Default: 0',
            },
            limit: { type: 'number', description: 'Array mode: max messages to return (default: 10, max: 50)' },
            anchor_ts: {
              type: 'string',
              description:
                'Legacy mode: reference message timestamp. Presence of anchor_ts/before/after triggers legacy mode.',
            },
            before: { type: 'number', description: 'Legacy mode: messages before anchor_ts (default: 10, max: 50)' },
            after: { type: 'number', description: 'Legacy mode: messages after anchor_ts (default: 0, max: 50)' },
          },
        },
      },
      {
        name: 'download_thread_file',
        description:
          'Download a file attached to a thread message. Returns the local temp path so you can use the Read tool to examine it. Supports PDFs, text files, code files, archives, AND images (png, jpg, gif, webp, etc — Claude can read images natively). WARNING: Do NOT use this for audio/video files — they cannot be read by the Read tool.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            file_url: { type: 'string', description: 'The url_private_download from a message file attachment' },
            file_name: { type: 'string', description: 'Original file name (used for temp file naming)' },
          },
          required: ['file_url', 'file_name'],
        },
      },
      {
        name: 'send_thread_message',
        description:
          'Reply to the current conversation thread. Supports markdown formatting (bold, italic, code, links, headings).',
        inputSchema: {
          type: 'object' as const,
          properties: {
            text: {
              type: 'string',
              description: 'Message text (markdown supported — converted to Slack mrkdwn automatically)',
            },
            thread: { type: 'string', description: '"work" (default) or "source" (original thread before migration)' },
          },
          required: ['text'],
        },
      },
      {
        name: 'send_file',
        description: [
          'Upload a file from the local filesystem to a Slack thread.',
          'Supports any file type up to 1GB. The file is shared as a thread reply.',
          'Use this for code outputs, reports, logs, archives, or any generated artifact.',
          ARTIFACT_KEY_NOTE,
        ].join('\n'),
        inputSchema: {
          type: 'object' as const,
          properties: {
            file_path: { type: 'string', description: 'Absolute path to the file on local filesystem' },
            filename: { type: 'string', description: 'Display name in Slack (defaults to basename of file_path)' },
            title: { type: 'string', description: 'File title shown in Slack' },
            initial_comment: { type: 'string', description: 'Message posted alongside the file' },
            url: {
              type: 'string',
              description:
                "The http(s) address this session also serves the file at (e.g. the html skill's published page). The dashboard artifact then opens it live; no separate send_link.",
            },
            thread: { type: 'string', description: 'Which thread to upload to: "work" (default) or "source"' },
            artifact_key: { type: 'string', description: ARTIFACT_KEY_PARAM },
            ...uploadTarget,
          },
          required: ['file_path'],
        },
      },
      {
        name: 'send_media',
        description: [
          'Upload a media file (image, audio, or video) to a Slack thread.',
          'Validates that the file is a supported media type before uploading.',
          '',
          'Supported formats:',
          '- Images: jpg, jpeg, png, gif, webp, svg, bmp, ico, tiff, heic, heif, avif',
          '- Audio: mp3, wav, ogg, flac, m4a, aac, wma',
          '- Video: mp4, mov, avi, mkv, webm, wmv, m4v, mpg, mpeg, 3gp',
          ARTIFACT_KEY_NOTE,
        ].join('\n'),
        inputSchema: {
          type: 'object' as const,
          properties: {
            file_path: { type: 'string', description: 'Absolute path to the media file' },
            filename: { type: 'string', description: 'Display name in Slack (defaults to basename of file_path)' },
            title: { type: 'string', description: 'Media title shown in Slack' },
            alt_text: { type: 'string', description: 'Alt text for images (accessibility)' },
            initial_comment: { type: 'string', description: 'Message posted alongside the media' },
            thread: { type: 'string', description: 'Which thread to upload to: "work" (default) or "source"' },
            artifact_key: { type: 'string', description: ARTIFACT_KEY_PARAM },
            ...uploadTarget,
          },
          required: ['file_path'],
        },
      },
      {
        name: 'send_link',
        description: [
          'Post a link to the Slack thread and add it to the session artifacts on the dashboard (산출물):',
          'clicking it there opens the URL in a new tab.',
          'Use it for a URL this session made: a page or app it serves (a local or LAN web server, a dev server),',
          'or something it published elsewhere (a YouTube video, a GitHub release asset).',
          'A file you have on disk goes with send_file / send_media instead — those keep a copy the dashboard can',
          'preview and play. A page you upload AND serve: use send_file with url (one artifact that also opens live),',
          'not send_file plus send_link.',
          'http(s) only; no credentials in the URL. Use the LAN address, not localhost, when others must open it.',
        ].join('\n'),
        inputSchema: {
          type: 'object' as const,
          properties: {
            url: { type: 'string', description: 'The http(s) URL to share' },
            title: { type: 'string', description: 'What it is — the link text in Slack and the artifact name' },
            comment: {
              type: 'string',
              description:
                'A line posted above the link, as plain text (mrkdwn control characters are escaped; max 3000)',
            },
            thread: { type: 'string', description: 'Which thread to post to: "work" (default) or "source"' },
          },
          required: ['url'],
        },
      },
      ...(this.jobOutput ? this.channelTools(this.jobOutput()) : []),
    ];
  }

  /** #1584 — a cron job's turn: how it reads and posts in the channels its owner declared on the job. */
  private channelTools(now: JobOutput | undefined): ToolDefinition[] {
    const where = !now
      ? 'This cron job may not use any channel now.'
      : now.channels.length > 0
        ? `Output channels of this cron job (${now.job}): ${now.channels.join(', ')}.`
        : `This cron job (${now.job}) has no output channel yet: its owner types "cron output ${now.job} <#channel>" (or <@person>) in Slack first.`;
    const channel = {
      type: 'string',
      description:
        "Channel ID: one of this cron job's output channels. A person's ID (U…) among them is the bot's DM to that person.",
    };
    return [
      {
        name: 'get_channel_messages',
        description: [
          'Read messages of a channel this cron job reports to (or of one thread in it), oldest first, with the real',
          "names of the people. Use it to see what was said there, and whether today's report is already up before you",
          'post it (include_metadata). next_cursor reads on. In a channel it gives the page BEFORE this one (older',
          'messages, again oldest first: put them in front), in a thread the page after it.',
          'has_more without next_cursor: ask again, in a channel with latest = the first ts here, in a thread with oldest = the last.',
          "Of a person's DM it gives only what this cron job posted there; incomplete says that it did not look through all of it.",
          'Files an earlier turn sent there are not in it: that one is missing does not say that it did not arrive.',
          where,
        ].join('\n'),
        inputSchema: {
          type: 'object' as const,
          properties: {
            channel,
            thread_ts: { type: 'string', description: 'Read this thread of the channel instead of the channel itself' },
            oldest: { type: 'string', description: 'Only messages after this time (Unix seconds, or a message ts)' },
            latest: { type: 'string', description: 'Only messages before this time (Unix seconds, or a message ts)' },
            limit: { type: 'number', description: 'Messages per page (default: 50, max: 200)' },
            cursor: { type: 'string', description: 'next_cursor of the page before' },
            include_metadata: { type: 'boolean', description: "Also each message's metadata (the marker you posted)" },
            include_blocks: { type: 'boolean', description: "Also each message's Block Kit blocks" },
          },
          required: ['channel'],
        },
      },
      {
        name: 'post_channel_message',
        description: [
          'Post as the bot in a channel this cron job reports to: a new message, or with thread_ts a reply under a',
          'message this bot posted there. Returns its ts and permalink; files go under it with send_file / send_media',
          '(channel + thread_ts). This is the way to post a report outside your own thread: never look for a bot token.',
          'Links are not unfurled. For your own thread use send_thread_message.',
          'A text a script wrote to a file goes with text_file, not retyped.',
          where,
        ].join('\n'),
        inputSchema: {
          type: 'object' as const,
          properties: {
            channel,
            text: {
              type: 'string',
              description:
                'Slack mrkdwn, sent as written (*bold*, _italic_, <url|label>). With blocks: the notification.',
            },
            text_file: {
              type: 'string',
              description: `Instead of text: the absolute path of a text file, in UTF-8, posted as it is (at most ${MAX_TEXT} characters)`,
            },
            blocks: { type: 'array', items: { type: 'object' }, description: BLOCKS_NOTE },
            metadata: {
              type: 'object',
              description:
                'Message metadata { event_type, event_payload }: a marker get_channel_messages can find again, e.g. the date of a daily report',
            },
            thread_ts: { type: 'string', description: 'Reply under this message (one this bot posted in the channel)' },
          },
          required: ['channel'],
        },
      },
      {
        name: 'update_channel_message',
        description:
          'Change a message this cron job posted in a channel this cron job reports to (a report that says how far the work is). Give text and blocks as they should be now: without blocks it shows its text alone.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            channel,
            ts: { type: 'string', description: 'The ts post_channel_message returned' },
            text: { type: 'string', description: 'Slack mrkdwn, as in post_channel_message' },
            blocks: { type: 'array', items: { type: 'object' }, description: BLOCKS_NOTE },
          },
          required: ['channel', 'ts', 'text'],
        },
      },
    ];
  }

  async handleTool(name: string, args: Record<string, unknown>, context?: ToolCallContext): Promise<ToolResult> {
    return callSignal.run(context?.signal, () => this.callTool(name, args));
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case 'get_thread_messages':
        return await this.handleGetThreadMessages(args as any);
      case 'download_thread_file':
        return await this.handleDownloadFile(args as any);
      case 'send_thread_message':
        return await this.handleSendThreadMessage(args as any);
      case 'send_file':
        return await this.handleSendFile(args as any);
      case 'send_media':
        return await this.handleSendMedia(args as any);
      case 'send_link':
        return await this.handleSendLink(args as any);
      case 'get_channel_messages':
        return this.answer(await this.outputChannels(name).read(args as ReadChannelArgs));
      case 'post_channel_message':
        return await this.handlePostChannelMessage(args as PostChannelArgs);
      case 'update_channel_message':
        // This thread's messages are the host's (the card's header, its question).
        if (args.channel === this.context.channel && args.ts === this.context.threadTs) {
          throw new Error('That is the top of your own thread: it is not yours to change');
        }
        return this.answer(await this.outputChannels(name).update(args as UpdateChannelArgs));
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  /**
   * Override formatError for enriched Slack error responses.
   */
  protected override formatError(toolName: string, error: unknown): ToolResult {
    this.logger.failure(toolName, error);

    const slackErrorCode = (error as any)?.data?.error as string | undefined;
    // A client that does not wait out a rate limit itself (`poster`) says how long it is.
    const waitSeconds = (error as any)?.code === ErrorCode.RateLimitedError ? (error as any).retryAfter : undefined;
    const isRateLimited =
      waitSeconds !== undefined || (error as any)?.status === 429 || slackErrorCode === 'ratelimited';
    const isAuthError = slackErrorCode === 'invalid_auth' || slackErrorCode === 'not_authed';
    const message = error instanceof Error ? error.message : String(error);

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: message,
            ...(slackErrorCode ? { slack_error: slackErrorCode } : {}),
            retryable: isRateLimited,
            ...(waitSeconds !== undefined ? { retry_after_seconds: waitSeconds } : {}),
            ...(isAuthError ? { hint: 'Bot token may be invalid or expired' } : {}),
            ...(slackErrorCode === 'not_in_channel' ? { hint: 'Someone must invite the bot to that channel' } : {}),
          }),
        },
      ],
      isError: true,
    };
  }

  // ── Thread resolution ────────────────────────────────

  /**
   * Resolve which thread to target based on "source" | "work" selector.
   * Default is "work" (current session thread). "source" returns original thread before migration.
   */
  private resolveThread(thread?: string): { channel: string; threadTs: string } {
    if (thread && thread !== 'work' && thread !== 'source') {
      throw new Error(`Invalid thread selector: "${thread}". Must be "work" or "source".`);
    }
    if (thread === 'source') {
      if (!this.context.sourceThreadTs) {
        throw new Error(
          'No source thread available — this session was not created from a mid-thread mention with thread migration',
        );
      }
      return {
        channel: this.context.sourceChannel || this.context.channel,
        threadTs: this.context.sourceThreadTs,
      };
    }
    // default: work thread
    return { channel: this.context.channel, threadTs: this.context.threadTs };
  }

  // ── a cron job's output channels (#1584) ─────────────

  private answer(reply: object): ToolResult {
    return { content: [{ type: 'text' as const, text: JSON.stringify(reply, null, 2) }] };
  }

  /** The job's channels; a turn that does no job's work has none, whatever it calls. */
  private outputChannels(tool: string): OutputChannels {
    if (!this.jobOutput) throw new Error(`${tool}: only a cron job's turn posts outside its own thread`);
    return new OutputChannels(this.slack, this.poster, this.jobOutput, this.names, this.filesThere);
  }

  private async handlePostChannelMessage(args: PostChannelArgs): Promise<ToolResult> {
    // What is said in this thread goes through the host: its place in the line, the conversation's record.
    if (args.channel === this.context.channel && args.thread_ts === this.context.threadTs) {
      throw new Error('That is your own thread: use send_thread_message');
    }
    const outputs = this.outputChannels('post_channel_message');
    const reply = await outputs.post(args.text_file === undefined ? args : await this.withFileText(args));
    this.logger.info('Posted to an output channel', {
      job: this.jobOutput?.()?.job,
      channel: reply.channel,
      ts: reply.ts,
    });
    return this.answer(reply);
  }

  /** The post with the text its file holds: a file `send_file` may send, short enough for one message. */
  private async withFileText({ text_file, ...args }: PostChannelArgs): Promise<PostChannelArgs> {
    if (args.text !== undefined) throw new Error('Give either text or text_file');
    // A node's file is brought here by the path that names it: nothing else may name one of this host's.
    if (typeof text_file !== 'string' || !text_file) throw new Error('text_file must be the absolute path of a file');
    const roots = uploadRoots(this.env);
    const limit = { bytes: MAX_TEXT_FILE_BYTES, refusal: () => TEXT_TOO_LONG };
    const { resolvedPath, size, cleanup } = await validateFilePath(text_file, roots.own, roots.extra, limit);
    try {
      const file = await fs.open(resolvedPath);
      try {
        // One byte more than fits says that it is too long: never the whole of a file that grew meanwhile.
        const parts: Buffer[] = [];
        const bytes = file.createReadStream({ end: MAX_TEXT_FILE_BYTES, autoClose: false });
        for await (const part of bytes) parts.push(part);
        const read = Buffer.concat(parts);
        if (read.length > MAX_TEXT_FILE_BYTES) throw new Error(TEXT_TOO_LONG);
        if (read.length !== size) throw new Error('text_file changed while it was read: post it once it is written');
        const text = utf8Text(read);
        if (text.length > MAX_TEXT) throw new Error(TEXT_TOO_LONG);
        return { ...args, text };
      } finally {
        await file.close();
      }
    } finally {
      await cleanup?.();
    }
  }

  /** Where an upload goes: this session's thread, or under the bot's own message in an output channel. */
  private async resolveUpload(args: { thread?: string; channel?: string; thread_ts?: string }): Promise<UploadTarget> {
    if (args.channel === undefined && args.thread_ts === undefined) return this.resolveThread(args.thread);
    if (args.thread !== undefined) throw new Error('Give either thread, or channel with thread_ts');
    // This thread by its address is this thread: its line, its versions, the card's artifacts.
    if (args.channel === this.context.channel && args.thread_ts === this.context.threadTs) return this.resolveThread();
    const outputs = this.outputChannels('An upload with channel or thread_ts');
    const channel = await outputs.open(args.channel);
    if (!args.thread_ts) throw new Error('thread_ts is required with channel: post_channel_message first, then its ts');
    const threadTs = await outputs.ownThread(channel, args.thread_ts);
    const shareThere: UploadTarget['shareThere'] = async (share) => {
      await outputs.open(args.channel);
      return outputs.once(share, threadTs);
    };
    return { channel, threadTs, shareThere };
  }

  // ── get_thread_messages ──────────────────────────────

  private async handleGetThreadMessages(args: {
    thread?: string;
    offset?: number;
    limit?: number;
    anchor_ts?: string;
    before?: number;
    after?: number;
  }): Promise<ToolResult> {
    const resolved = this.resolveThread(args.thread);

    const isLegacyMode = args.anchor_ts !== undefined || args.before !== undefined || args.after !== undefined;

    if (isLegacyMode) {
      return this.handleLegacyMode(args, resolved);
    }
    return this.handleArrayMode(args, resolved);
  }

  private async handleArrayMode(
    args: { offset?: number; limit?: number },
    resolved: { channel: string; threadTs: string },
  ): Promise<ToolResult> {
    const offset = Math.max(args.offset ?? 0, 0);
    const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);

    const totalCount = await getTotalCount(this.slack, resolved.channel, resolved.threadTs, this.logger);
    const clampedOffset = Math.min(offset, Math.max(totalCount - 1, 0));

    const messages = await fetchThreadSlice(
      this.slack,
      resolved.channel,
      resolved.threadTs,
      clampedOffset,
      limit,
      totalCount,
    );
    const formatted = messages.map((m: any) => formatSingleMessage(m));
    const hasMore = clampedOffset + formatted.length < totalCount;

    const result: GetThreadMessagesResult = {
      thread_ts: resolved.threadTs,
      channel: resolved.channel,
      total_count: totalCount,
      offset: clampedOffset,
      returned: formatted.length,
      messages: formatted,
      has_more: hasMore,
    };

    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  }

  private async handleLegacyMode(
    args: { anchor_ts?: string; before?: number; after?: number },
    resolved: { channel: string; threadTs: string },
  ): Promise<ToolResult> {
    const anchorTs = args.anchor_ts || this.context.mentionTs;
    const before = Math.min(Math.max(args.before ?? 10, 0), 50);
    const after = Math.min(Math.max(args.after ?? 0, 0), 50);

    const { messages: beforeMessages, rootWasInjected } = await fetchMessagesBefore(
      this.slack,
      resolved.channel,
      resolved.threadTs,
      anchorTs,
      before,
    );
    const afterMessages =
      after > 0 ? await fetchMessagesAfter(this.slack, resolved.channel, resolved.threadTs, anchorTs, after) : [];

    const allMessages = [...beforeMessages, ...afterMessages];
    const formatted = allMessages.map((m) => formatSingleMessage(m));
    const totalCount = await getTotalCount(this.slack, resolved.channel, resolved.threadTs, this.logger);

    const approxOffset = formatted.length > 0 ? Math.max(totalCount - before - after, 0) : 0;
    // Subtract injected root from length comparison to avoid false positive:
    // when root is prepended beyond count, length > before even if no unseen messages exist.
    const effectiveBeforeLen = rootWasInjected ? beforeMessages.length - 1 : beforeMessages.length;
    const hasMore = before > 0 ? effectiveBeforeLen >= before : after > 0 ? afterMessages.length === after : false;

    const result: GetThreadMessagesResult = {
      thread_ts: resolved.threadTs,
      channel: resolved.channel,
      total_count: totalCount,
      offset: approxOffset,
      returned: formatted.length,
      messages: formatted,
      has_more: hasMore,
    };

    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  }

  // ── send_thread_message ────────────────────────────────

  /**
   * The host says it (.prd/49 §3, D8): this server writes no message of its own — one conversion, one order in the
   * thread, one record of what was said, whoever said it.
   */
  private async handleSendThreadMessage(args: { text: string; thread?: string }): Promise<ToolResult> {
    if (!args.text) throw new Error('text is required');

    const resolved = this.resolveThread(args.thread);
    if (!this.threadOutput) throw new Error('This host gives no way to post to the thread');
    this.logger.info('Sending message', { thread: args.thread || 'work', channel: resolved.channel });

    const sent = await this.threadOutput.send({
      channel: resolved.channel,
      threadTs: resolved.threadTs,
      markdown: args.text,
      signal: callSignal.getStore(),
    });
    if (sent.error) this.logger.warn('A later part of the message was not sent', { error: String(sent.error) });

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            sent: true,
            channel: resolved.channel,
            thread_ts: resolved.threadTs,
            message_ts: sent.ts || '',
            ...(sent.overflowTs.length > 0 ? { overflow_ts: sent.overflowTs } : {}),
            ...(sent.error ? { incomplete: 'a later part of the message was not sent' } : {}),
          }),
        },
      ],
    };
  }

  // ── download_thread_file ─────────────────────────────

  private async handleDownloadFile(args: { file_url: string; file_name: string }): Promise<ToolResult> {
    const { file_url, file_name } = args;

    if (!file_url) throw new Error('file_url is required');
    if (!file_name) throw new Error('file_name is required');

    // Block audio/video downloads (can't be read), but ALLOW images (Claude reads them natively)
    if (isNonVisualMedia(undefined, file_name)) {
      this.logger.warn('Blocked non-visual media file download', { name: file_name });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              blocked: true,
              name: file_name,
              reason:
                'Audio/video files cannot be read. Reference by name and metadata only. (Images ARE allowed — use download_thread_file for those.)',
            }),
          },
        ],
      };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(file_url);
    } catch {
      throw new Error(`Invalid file URL: ${file_url}`);
    }
    if (parsedUrl.protocol !== 'https:') {
      throw new Error(`Refused to download over insecure protocol: ${parsedUrl.protocol}`);
    }
    if (!ALLOWED_FILE_HOSTS.has(parsedUrl.hostname)) {
      throw new Error(
        `Refused to send auth token to untrusted host: ${parsedUrl.hostname}. Allowed: ${[...ALLOWED_FILE_HOSTS].join(', ')}`,
      );
    }

    const signal = callSignal.getStore();
    const response = await fetch(file_url, { headers: { Authorization: `Bearer ${this.token}` }, signal });
    if (!response.ok) throw new Error(`File download failed: ${response.status} ${response.statusText}`);

    // The daemon names the speaker's download directory (SOMA_DOWNLOAD_DIR); downloads older than a week go.
    const tempDir = this.env.SOMA_DOWNLOAD_DIR || path.join(os.tmpdir(), 'slack-mcp-files');
    await fs.mkdir(tempDir, { recursive: true, mode: 0o700 });
    await pruneOldDownloads(tempDir);
    const safeName = path.basename(file_name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const tempPath = path.join(tempDir, `${Date.now()}_${safeName}`);
    const size = await saveBody(response, tempPath, signal);

    this.logger.info('Downloaded file', { name: file_name, path: tempPath, size });

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            path: tempPath,
            name: file_name,
            size,
            hint: 'Use the Read tool to examine this file. Claude can read both text files and images natively.',
          }),
        },
      ],
    };
  }

  // ── upload version (#1074) ─────────────────────────────

  /** The version this upload is; null when the daemon gave no index or it cannot be read (never blocks the upload). */
  private async uploadVersion(file: string, displayName: string, artifactKey: unknown): Promise<UploadVersion | null> {
    try {
      const lang: VersionLang = this.env.SOMA_DISPLAY_LANG === 'en' ? 'en' : 'ko';
      return await planUploadVersion({
        indexPath: this.env.SOMA_ARTIFACT_INDEX || undefined,
        filePath: file,
        displayName,
        artifactKey,
        lang,
        sent: this.uploadVersions.sent(),
      });
    } catch (err) {
      this.logger.warn('Could not work out the upload version', { name: displayName, error: (err as Error).message });
      return null;
    }
  }

  /**
   * Plan the version, upload with the version line in the comment, and remember what was sent — one upload of a
   * key at a time, so two uploads of one report in one turn announce 2 and 3 as the daemon records them.
   */
  private async uploadVersioned(
    file: string,
    displayName: string,
    artifactKey: unknown,
    initialComment: string | undefined,
    uploadArgs: Upload,
    shareThere?: UploadTarget['shareThere'],
  ): Promise<{ version: UploadVersion | null; uploadedFile: any }> {
    if (shareThere) {
      // A file for another channel is no artifact of this card, so no version of one.
      if (initialComment) uploadArgs.initial_comment = initialComment;
      const bytes = this.slack.files;
      const files = {
        getUploadURLExternal: async (args: Parameters<typeof bytes.getUploadURLExternal>[0]) => {
          const place = await bytes.getUploadURLExternal(args);
          if (place.file_id) this.filesThere.add(place.file_id);
          return place;
        },
        completeUploadExternal: this.poster.files.completeUploadExternal.bind(this.poster.files),
      };
      const uploadedFile = await uploadFile({ files }, file, uploadArgs, callSignal.getStore(), shareThere);
      return { version: null, uploadedFile };
    }
    return this.uploadVersions.serialize(uploadKey(displayName, artifactKey), async () => {
      const version = await this.uploadVersion(file, displayName, artifactKey);
      const comment = commentWithVersion(version?.note ?? '', initialComment);
      if (comment) uploadArgs.initial_comment = comment;
      const uploadedFile = await uploadFile(
        this.slack,
        file,
        uploadArgs,
        callSignal.getStore(),
        this.sharing(uploadArgs.channel_id, uploadArgs.thread_ts),
      );
      // Not a new version when unchanged: the daemon keeps the version it has.
      if (version && version.changed !== false && uploadedFile?.id)
        this.uploadVersions.remember(uploadedFile.id, version);
      return { version, uploadedFile };
    });
  }

  /** The call that puts something in a thread, in that thread's line (the host's), told as landed once Slack has it. */
  private sharing(channel: string, threadTs: string): <T>(post: () => Promise<T>) => Promise<T> {
    const host = this.threadOutput;
    if (!host) return (post) => post();
    return (post) =>
      host.place(channel, threadTs, async (landed) => {
        const done = await post();
        landed();
        return done;
      });
  }

  // ── send_file ──────────────────────────────────────────

  private async handleSendFile(args: {
    file_path: string;
    filename?: string;
    title?: string;
    initial_comment?: string;
    url?: string;
    thread?: string;
    channel?: string;
    thread_ts?: string;
    artifact_key?: string;
  }): Promise<ToolResult> {
    const resolved = await this.resolveUpload(args);
    // A non-admin's file is uploaded from a snapshot the bot took of the file it checked, never re-read by path.
    const roots = uploadRoots(this.env);
    const { resolvedPath, size, cleanup } = await validateFilePath(args.file_path, roots.own, roots.extra);
    try {
      const displayName = args.filename || path.basename(resolvedPath);
      // Checked before the upload, so a bad URL uploads nothing.
      const url = args.url !== undefined && args.url !== '' ? validateLinkUrl(args.url) : undefined;
      this.logger.info('Uploading file', {
        name: displayName,
        size,
        path: resolvedPath,
        thread: args.thread || 'work',
      });

      const uploadArgs: Upload = {
        filename: displayName,
        channel_id: resolved.channel,
        thread_ts: resolved.threadTs,
      };
      if (args.title) uploadArgs.title = args.title;
      const { version, uploadedFile } = await this.uploadVersioned(
        resolvedPath,
        displayName,
        args.artifact_key,
        args.initial_comment,
        uploadArgs,
        resolved.shareThere,
      );

      if (!uploadedFile?.id) {
        throw new Error('File upload succeeded but Slack returned no file metadata');
      }

      this.logger.info('File uploaded', { name: displayName, size, file_id: uploadedFile.id });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              uploaded: true,
              file_id: uploadedFile.id,
              filename: displayName,
              size,
              ...(url ? { url } : {}),
              permalink: uploadedFile.permalink || '',
              channel: args.channel ?? resolved.channel,
              thread_ts: resolved.threadTs,
              ...(resolved.shareThere ? { elsewhere: true } : {}),
              ...versionFields(version),
            }),
          },
        ],
      };
    } finally {
      await cleanup?.();
    }
  }

  // ── send_media ─────────────────────────────────────────

  private async handleSendMedia(args: {
    file_path: string;
    filename?: string;
    title?: string;
    alt_text?: string;
    initial_comment?: string;
    thread?: string;
    channel?: string;
    thread_ts?: string;
    artifact_key?: string;
  }): Promise<ToolResult> {
    const resolved = await this.resolveUpload(args);
    // A non-admin's file is uploaded from a snapshot the bot took of the file it checked, never re-read by path.
    const roots = uploadRoots(this.env);
    const { resolvedPath, size, cleanup } = await validateFilePath(args.file_path, roots.own, roots.extra);
    try {
      const displayName = args.filename || path.basename(resolvedPath);

      const ext = path.extname(resolvedPath).toLowerCase().slice(1);
      if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
        throw new Error(`Unsupported media type: .${ext}. Allowed: ${[...ALLOWED_MEDIA_EXTENSIONS].join(', ')}`);
      }

      const media_type = getMediaType(ext);
      this.logger.info('Uploading media', {
        name: displayName,
        size,
        media_type,
        path: resolvedPath,
        thread: args.thread || 'work',
      });

      const uploadArgs: Upload = {
        filename: displayName,
        channel_id: resolved.channel,
        thread_ts: resolved.threadTs,
      };
      if (args.title) uploadArgs.title = args.title;
      if (args.alt_text) uploadArgs.alt_text = args.alt_text;
      const { version, uploadedFile } = await this.uploadVersioned(
        resolvedPath,
        displayName,
        args.artifact_key,
        args.initial_comment,
        uploadArgs,
        resolved.shareThere,
      );

      if (!uploadedFile?.id) {
        throw new Error('Media upload succeeded but Slack returned no file metadata');
      }

      this.logger.info('Media uploaded', { name: displayName, size, file_id: uploadedFile.id, media_type });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              uploaded: true,
              file_id: uploadedFile.id,
              filename: displayName,
              size,
              media_type,
              permalink: uploadedFile.permalink || '',
              channel: args.channel ?? resolved.channel,
              thread_ts: resolved.threadTs,
              ...(resolved.shareThere ? { elsewhere: true } : {}),
              ...versionFields(version),
            }),
          },
        ],
      };
    } finally {
      await cleanup?.();
    }
  }

  // ── send_link ──────────────────────────────────────────

  private async handleSendLink(args: {
    url: string;
    title?: string;
    comment?: string;
    thread?: string;
  }): Promise<ToolResult> {
    const resolved = this.resolveThread(args.thread);
    const reply = await postLink(
      this.slack as unknown as LinkClient,
      resolved,
      args,
      this.sharing(resolved.channel, resolved.threadTs),
    );
    this.logger.info('Link sent', { url: reply.url, ts: reply.ts, thread: args.thread || 'work' });
    return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }] };
  }
}
