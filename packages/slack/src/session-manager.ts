import { Logger } from '@soma/common/logger';
import { EXPIRY_WARNING_CLEARED_TEXT } from './lifecycle-text';
import { MessageFormatter } from './message-formatter';
import type { ReactionManager } from './reaction-manager';
import type { SlackApiHelper } from './slack-api-helper';
import type { SessionTheme } from './task-list-block-builder';
import type { SessionLink, SessionLinkHistory, SessionLinks } from './thread-header-builder';

export type ActivityState = 'working' | 'waiting' | 'idle';

export interface ConversationSession {
  ownerId: string;
  ownerName?: string;
  currentInitiatorId?: string;
  currentInitiatorName?: string;
  channelId: string;
  threadTs?: string;
  sessionId?: string;
  isActive?: boolean;
  lastActivity: Date;
  workingDirectory?: string;
  title?: string;
  model?: string;
  warningMessageTs?: string;
  lastWarningSentAt?: number;
  userId: string;
  state?: string;
  workflow?: string;
  links?: SessionLinks;
  linkHistory?: SessionLinkHistory;
  activityState?: ActivityState;
  sleepStartedAt?: Date;
  conversationId?: string;
  shutdownNotificationSent?: boolean;
  shutdownNotifiedAt?: number;
  wasWorkingAtShutdown?: boolean;
  /** When the current turn leg began (the registry's `beginTurn`); undefined when no turn runs. */
  activeLegStartedAtMs?: number;
  /** When `activityState` last changed. */
  activityStateChangedAt?: number;
  /** When a person last stopped this session (dashboard 중지, `!`) — set by the host's stop observer, saved. */
  lastPersonStopAtMs?: number;
  /**
   * Set by a person's stop (the work it hit: `activeLegStartedAtMs`, or `activityStateChangedAt` before a leg began),
   * cleared when new work begins (`clearPersonStop`: a turn leg, a switch to working). Present = the work a person
   * stopped is still this session's work.
   */
  personStoppedWorkAt?: number;
}

/** One session `stampShutdown` marked, for `postShutdownNotices` to tell. */
export interface ShutdownStamp {
  key: string;
  session: ConversationSession;
  wasWorking: boolean;
}

/** What `stampShutdown` did: the sessions to tell, and how to take it all back (a shutdown that did not go through). */
export interface ShutdownStamping {
  stamps: ShutdownStamp[];
  undo(): void;
}

/**
 * The work a session is on now: its turn leg's start, or — before a leg begins (a turn still being prepared, a button
 * that marks the session working first) — the moment it last changed state.
 */
function currentWorkMarker(
  session: Pick<ConversationSession, 'activeLegStartedAtMs' | 'activityStateChangedAt'>,
): number {
  return session.activeLegStartedAtMs ?? session.activityStateChangedAt ?? 0;
}

/** Z 2026-11-23 — a person stopped this session (dashboard 중지, `!`): record when, and which work it hit. */
export function markPersonStop(
  session: Pick<
    ConversationSession,
    'lastPersonStopAtMs' | 'personStoppedWorkAt' | 'activeLegStartedAtMs' | 'activityStateChangedAt'
  >,
  now: number,
): void {
  session.lastPersonStopAtMs = now;
  session.personStoppedWorkAt = currentWorkMarker(session);
}

/** New work begins (a turn leg, a switch to working): the stop no longer speaks for this session's work. */
export function clearPersonStop(session: Pick<ConversationSession, 'personStoppedWorkAt'>): void {
  session.personStoppedWorkAt = undefined;
}

/**
 * Z 2026-11-23 — a person stopped this session and no new work has begun since (`personStoppedWorkAt` is set by the
 * stop and cleared by new work). Its `working` is then only what the stop could not unwind (a turn stuck after its
 * abort, or one still starting), and a restart must not resume it. Cleared rather than compared by clock, so new work
 * that begins in the stop's millisecond — or after the clock moved back — is never read as stopped.
 */
export function stoppedByPersonSinceTurnStart(session: Pick<ConversationSession, 'personStoppedWorkAt'>): boolean {
  return typeof session.personStoppedWorkAt === 'number';
}

export interface ClaudeSessionUiReader {
  getAllSessions(): Map<string, ConversationSession>;
  getSessionByKey(sessionKey: string): ConversationSession | null | undefined;
  getSessionKey(channelId: string, threadTs?: string): string;
  terminateSession(sessionKey: string): boolean;
}

export interface GitHubPRDetails {
  state: string;
  merged: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  draft: boolean;
  head: string;
  base: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  to: {
    statusCategory: string;
  };
}

export interface LinkMetadata {
  status?: string;
}

export interface SessionUiManagerProviders {
  getConversationUrl?: (conversationId: string) => string;
  extractJiraKey?: (url: string) => string | null;
  fetchGitHubPRDetails?: (link: SessionLink) => Promise<GitHubPRDetails | undefined>;
  fetchGitHubPRReviewStatus?: (link: SessionLink) => Promise<'approved' | 'changes_requested' | 'pending' | undefined>;
  fetchJiraTransitions?: (issueKey: string) => Promise<JiraTransition[]>;
  fetchLinkMetadata?: (link: SessionLink) => Promise<LinkMetadata | undefined>;
  getStatusEmoji?: (status: string | undefined, type?: string) => string;
  isPRMergeable?: (details: GitHubPRDetails) => boolean;
  getUserSessionTheme?: (userId: string) => SessionTheme;
  getModelDisplayName?: (model: string) => string;
  /** The user's default model — what a session with no model of its own runs on. */
  getUserDefaultModel?: (userId: string) => string | undefined;
  /** Idle-to-sleep and sleep-to-end durations the host's lifecycle policy uses. */
  getSessionLifecycle?: () => SessionLifecycleDurations;
}

export interface SessionLifecycleDurations {
  sleepAfterMs: number;
  archiveAfterMs: number;
}

const THEME_NAMES: Record<SessionTheme, string> = {
  default: 'Default (Rich Card)',
  compact: 'Compact',
  minimal: 'Minimal',
};

let sessionUiManagerProviders: Required<SessionUiManagerProviders> = {
  getConversationUrl: (conversationId) => `/conversations/${conversationId}`,
  extractJiraKey: () => null,
  fetchGitHubPRDetails: async () => undefined,
  fetchGitHubPRReviewStatus: async () => undefined,
  fetchJiraTransitions: async () => [],
  fetchLinkMetadata: async () => undefined,
  getStatusEmoji: () => '',
  isPRMergeable: () => false,
  getUserSessionTheme: () => 'default',
  getModelDisplayName: (model) => model,
  getUserDefaultModel: () => undefined,
  getSessionLifecycle: () => ({ sleepAfterMs: 24 * 60 * 60 * 1000, archiveAfterMs: 7 * 24 * 60 * 60 * 1000 }),
};

export function setSessionUiManagerProviders(providers: SessionUiManagerProviders): void {
  sessionUiManagerProviders = {
    ...sessionUiManagerProviders,
    ...providers,
  };
}

/** The lifecycle durations notices and countdowns state (host policy; 24h / 7d default). */
export function getSessionLifecycleDurations(): SessionLifecycleDurations {
  return sessionUiManagerProviders.getSessionLifecycle();
}

export interface FormatSessionsOptions {
  showControls?: boolean; // Show kill buttons (default: true)
}

export type SayFn = (args: any) => Promise<any>;

/**
 * 세션 관련 UI 포맷팅 및 알림을 관리하는 클래스
 */
export class SessionUiManager {
  private logger = new Logger('SessionUiManager');

  private reactionManager?: ReactionManager;
  /** #1031 ⑤ — repaints a session's thread header (the host's surface), by session key. */
  private renderThreadHeader?: (sessionKey: string) => void;

  constructor(
    private claudeHandler: ClaudeSessionUiReader,
    private slackApi: SlackApiHelper,
  ) {}

  /**
   * Resolve the theme for a given user.
   * Returns stored theme or default ('default' Rich Card).
   */
  resolveTheme(userId: string): SessionTheme {
    return sessionUiManagerProviders.getUserSessionTheme(userId);
  }

  /**
   * Set reaction manager for lifecycle emojis (optional dependency)
   */
  setReactionManager(reactionManager: ReactionManager): void {
    this.reactionManager = reactionManager;
  }

  /**
   * #1031 ⑤ — how to repaint a session's thread header. The sleep transition
   * asks for one so the header states the sleep (optional dependency).
   */
  setThreadHeaderRenderer(render: (sessionKey: string) => void): void {
    this.renderThreadHeader = render;
  }

  /**
   * 사용자의 세션 목록을 Block Kit 형식으로 포맷팅
   * section.text + context 하이브리드 카드 레이아웃으로 정보를 구조화
   */
  async formatUserSessionsBlocks(
    userId: string,
    options: FormatSessionsOptions = {},
  ): Promise<{ text: string; blocks: any[] }> {
    const { showControls = true } = options;
    const allSessions = this.claudeHandler.getAllSessions();
    const userSessions: Array<{ key: string; session: ConversationSession }> = [];

    for (const [key, session] of allSessions.entries()) {
      if (session.ownerId === userId && session.sessionId) {
        // Include both active and sleeping sessions
        userSessions.push({ key, session });
      }
    }

    if (userSessions.length === 0) {
      return {
        text: '📭 활성 세션 없음',
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: '📭 *활성 세션 없음*\n\n현재 진행 중인 세션이 없습니다.',
            },
          },
        ],
      };
    }

    // 최근 활동 순 정렬
    userSessions.sort((a, b) => b.session.lastActivity.getTime() - a.session.lastActivity.getTime());

    // Group sessions by repository
    const repoGroups = new Map<string, Array<{ key: string; session: ConversationSession }>>();
    for (const item of userSessions) {
      const repoName = this.extractRepoName(item.session);
      if (!repoGroups.has(repoName)) {
        repoGroups.set(repoName, []);
      }
      repoGroups.get(repoName)!.push(item);
    }

    // Resolve theme for this user
    const theme = this.resolveTheme(userId);
    const themeLabel = THEME_NAMES[theme];

    const blocks: any[] = [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `📋 내 세션 목록 (${userSessions.length}개)`,
          emoji: true,
        },
      },
    ];

    // Theme indicator (context block)
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${themeLabel} · \`theme\`` }],
    });

    let sessionIndex = 0;
    const showGroupHeaders = repoGroups.size > 1;
    // Minimal theme skips dividers for density
    const useDividers = theme !== 'minimal';

    for (const [repoName, groupSessions] of repoGroups.entries()) {
      if (useDividers) blocks.push({ type: 'divider' });

      // Group header
      if (showGroupHeaders) {
        blocks.push({
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `📦 *${repoName}* (${groupSessions.length})`,
            },
          ],
        });
      }

      for (const { key, session } of groupSessions) {
        sessionIndex++;

        const cardBlocks = await this.buildSessionCard(sessionIndex, key, session, showControls, theme);
        blocks.push(...cardBlocks);
      }
    }

    if (useDividers) blocks.push({ type: 'divider' });

    // Add refresh button when controls are enabled
    if (showControls) {
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: {
              type: 'plain_text',
              text: '🔄 새로고침',
              emoji: true,
            },
            action_id: 'refresh_sessions',
          },
        ],
      });
    }

    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '💡 `terminate <session-key>` 명령으로도 세션을 종료할 수 있습니다.',
        },
      ],
    });

    return {
      text: `📋 내 세션 목록 (${userSessions.length}개)`,
      blocks,
    };
  }

  /**
   * Pre-fetched session card data shared across all themes
   */
  private async fetchCardData(session: ConversationSession, theme: SessionTheme = 'default') {
    const channelName = await this.slackApi.getChannelName(session.channelId);
    const timeAgo = MessageFormatter.formatTimeAgo(session.lastActivity);
    // No model of its own → the session runs on its owner's default model; show that one.
    const shownModel =
      session.model || sessionUiManagerProviders.getUserDefaultModel(session.ownerId || session.userId || '');
    const modelDisplay = shownModel ? sessionUiManagerProviders.getModelDisplayName(shownModel) : 'default';
    const permalink = session.threadTs ? await this.slackApi.getPermalink(session.channelId, session.threadTs) : null;
    const activityEmoji = this.formatActivityEmoji(session.activityState);

    // Default theme uses formatLinkHistoryContext() which gets metadata from linkHistory directly,
    // so skip expensive metadata API calls for default theme.
    let issueMeta: LinkMetadata | undefined;
    let prMeta: LinkMetadata | undefined;
    let reviewChip = '';

    if (theme !== 'default') {
      // Fetch metadata in parallel (only needed for compact/minimal themes)
      [issueMeta, prMeta] = await Promise.all([
        session.links?.issue ? sessionUiManagerProviders.fetchLinkMetadata(session.links.issue) : undefined,
        session.links?.pr ? sessionUiManagerProviders.fetchLinkMetadata(session.links.pr) : undefined,
      ]);

      // PR review status
      if (session.links?.pr?.provider === 'github' && prMeta?.status === 'open') {
        const reviewStatus = await sessionUiManagerProviders.fetchGitHubPRReviewStatus(session.links.pr);
        if (reviewStatus === 'approved') reviewChip = ' ✅';
        else if (reviewStatus === 'changes_requested') reviewChip = ' 🔴';
        else if (reviewStatus === 'pending') reviewChip = ' ⏳';
      }
    }

    const isSleeping = session.state === 'SLEEPING';
    const lifecycle = getSessionLifecycleDurations();
    const sleepCountdown = session.sleepStartedAt
      ? MessageFormatter.formatSleepExpiresIn(session.sleepStartedAt, lifecycle.archiveAfterMs)
      : '?';
    const awakeCountdown = MessageFormatter.formatExpiresIn(session.lastActivity, lifecycle.sleepAfterMs);
    const expiresText = isSleeping ? `💤 ⏳ ${sleepCountdown}` : `⏳ ${awakeCountdown}`;

    // Shorter expiry for compact themes
    const expiresShort = isSleeping ? `💤 ${sleepCountdown}` : awakeCountdown;

    // Conversation viewer URL (if conversation was recorded)
    const conversationUrl = session.conversationId
      ? sessionUiManagerProviders.getConversationUrl(session.conversationId)
      : null;

    return {
      channelName,
      timeAgo,
      modelDisplay,
      permalink,
      activityEmoji,
      issueMeta,
      prMeta,
      reviewChip,
      isSleeping,
      expiresText,
      expiresShort,
      conversationUrl,
    };
  }

  /**
   * Build a single session card as Block Kit blocks.
   * Dispatches to theme-specific layout builder (3-tier: default/compact/minimal).
   */
  private async buildSessionCard(
    index: number,
    sessionKey: string,
    session: ConversationSession,
    showControls: boolean,
    theme: SessionTheme = 'default',
  ): Promise<any[]> {
    const data = await this.fetchCardData(session, theme);
    const truncate = (s: string, max = 120) => (s.length > max ? s.slice(0, max) + '…' : s);

    const args = [index, sessionKey, session, showControls, data, truncate] as const;
    let blocks: any[];
    switch (theme) {
      case 'compact':
        blocks = this.buildCardCompact(...args);
        break;
      case 'minimal':
        blocks = this.buildCardMinimal(...args);
        break;
      case 'default':
      default:
        blocks = this.buildCardDefault(...args);
        break;
    }

    // Action buttons (shared across all themes)
    if (showControls) {
      const actionElements = await this.buildSessionActionButtons(sessionKey, session);
      if (actionElements.length > 0) {
        blocks.push({ type: 'actions', elements: actionElements });
      }
    }

    return blocks;
  }

  /**
   * Build terminate button accessory
   */
  private buildTerminateAccessory(
    sessionKey: string,
    session: ConversationSession,
    channelName: string,
    buttonText = '🗑️ 종료',
  ): any {
    return {
      type: 'button',
      text: { type: 'plain_text', text: buttonText, emoji: true },
      style: 'danger',
      value: sessionKey,
      action_id: 'terminate_session',
      confirm: {
        title: { type: 'plain_text', text: '세션 종료' },
        text: { type: 'mrkdwn', text: `정말로 이 세션을 종료하시겠습니까?\n*${session.title || channelName}*` },
        confirm: { type: 'plain_text', text: '종료' },
        deny: { type: 'plain_text', text: '취소' },
      },
    };
  }

  /**
   * Safely truncate mrkdwn text to Slack's 3000 char limit
   */
  private safeMrkdwn(text: string, limit = 2990): string {
    return text.length > limit ? text.slice(0, limit) + '…' : text;
  }

  /**
   * Format linkHistory entries into context text.
   * Shows up to maxPerType links per type (issue/pr/doc), with "+N more" overflow.
   */
  private formatLinkHistoryContext(linkHistory: SessionLinkHistory | undefined, maxPerType = 5): string {
    if (!linkHistory) return '';
    const parts: string[] = [];

    const formatLinks = (
      links: Array<{ url: string; label?: string; status?: string }>,
      emoji: string,
      type: 'issue' | 'pr' | 'doc',
    ) => {
      if (links.length === 0) return;
      const shown = links.slice(-maxPerType);
      const overflow = links.length - shown.length;
      for (const link of shown) {
        const statusEmoji = link.status
          ? ` ${sessionUiManagerProviders.getStatusEmoji(link.status, type === 'pr' ? 'pr' : undefined)}`
          : '';
        parts.push(`${emoji} <${link.url}|${link.label || link.url}>${statusEmoji}`);
      }
      if (overflow > 0) parts.push(`${emoji} +${overflow} more`);
    };

    formatLinks(linkHistory.issues || [], '🎫', 'issue');
    formatLinks(linkHistory.prs || [], '🔀', 'pr');
    formatLinks(linkHistory.docs || [], '📄', 'doc');

    return parts.join('  ·  ');
  }

  // ─── Default: Rich Card — title with issue/PR titles, workflow badge, conversation link ───
  private buildCardDefault(
    index: number,
    sessionKey: string,
    session: ConversationSession,
    showControls: boolean,
    data: any,
    truncate: (s: string, max?: number) => string,
  ): any[] {
    const blocks: any[] = [];

    // Build rich title: session title + issue/PR titles when available
    const titleParts: string[] = [];
    titleParts.push(`${data.activityEmoji}*${session.title || '대화'}*`);

    // Show active issue title if different from session title
    if (session.links?.issue?.title && session.links.issue.title !== session.title) {
      const issueLabel = session.links.issue.label || 'Issue';
      titleParts.push(`📋 <${session.links.issue.url}|${issueLabel}>: ${truncate(session.links.issue.title, 60)}`);
    }
    // Show active PR title if different from session title
    if (session.links?.pr?.title && session.links.pr.title !== session.title) {
      const prLabel = session.links.pr.label || 'PR';
      const prStatus = session.links.pr.status
        ? ` ${sessionUiManagerProviders.getStatusEmoji(session.links.pr.status, 'pr')}`
        : '';
      titleParts.push(`🔀 <${session.links.pr.url}|${prLabel}>: ${truncate(session.links.pr.title, 60)}${prStatus}`);
    }

    const sectionBlock: any = {
      type: 'section',
      text: { type: 'mrkdwn', text: this.safeMrkdwn(titleParts.join('\n')) },
    };
    blocks.push(sectionBlock);

    // Meta row: workflow + model + channel + time + expires
    const workflow = session.workflow || 'default';
    const metaParts: string[] = [
      `\`${workflow}\``,
      `\`${data.modelDisplay}\``,
      `#${data.channelName}`,
      data.timeAgo,
      data.expiresShort,
    ];
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: metaParts.join('  ·  ') }] });

    // Link history context (all tracked issues/PRs/docs with status)
    const linkContext = this.formatLinkHistoryContext(session.linkHistory, 5);
    if (linkContext) {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: this.safeMrkdwn(linkContext) }] });
    }

    // Actions: 💬 스레드 + 📝 대화 기록 + ✕ 종료
    const actionElements: any[] = [];
    if (data.permalink) {
      actionElements.push({
        type: 'button',
        text: { type: 'plain_text', text: '💬 스레드', emoji: true },
        url: data.permalink,
        action_id: `open_thread_${sessionKey.substring(0, 8)}`,
      });
    }
    if (data.conversationUrl) {
      actionElements.push({
        type: 'button',
        text: { type: 'plain_text', text: '📝 대화 기록', emoji: true },
        url: data.conversationUrl,
        action_id: `open_conv_${sessionKey.substring(0, 8)}`,
      });
    }
    if (showControls) {
      actionElements.push(this.buildTerminateAccessory(sessionKey, session, data.channelName, '✕'));
    }
    if (actionElements.length > 0) {
      blocks.push({ type: 'actions', elements: actionElements });
    }

    return blocks;
  }

  // ─── Compact: title + issue/PR titles, meta context, actions with conversation link ───
  private buildCardCompact(
    index: number,
    sessionKey: string,
    session: ConversationSession,
    showControls: boolean,
    data: any,
    truncate: (s: string, max?: number) => string,
  ): any[] {
    const blocks: any[] = [];

    // Section text: activityEmoji + title + model + timeAgo
    const titleText = `${data.activityEmoji}*${session.title || '대화'}* · \`${data.modelDisplay}\` · ${data.timeAgo}`;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: titleText } });

    // Context with active issue/pr label + title
    const contextParts: string[] = [];
    if (session.links?.issue) {
      const issue = session.links.issue;
      const issueStatus = data.issueMeta?.status
        ? ` ${sessionUiManagerProviders.getStatusEmoji(data.issueMeta.status)}`
        : '';
      const issueTitle = issue.title ? `: ${truncate(issue.title, 40)}` : '';
      contextParts.push(`📋 <${issue.url}|${issue.label || '이슈'}>${issueTitle}${issueStatus}`);
    }
    if (session.links?.pr) {
      const pr = session.links.pr;
      const prStatusEmoji = sessionUiManagerProviders.getStatusEmoji(data.prMeta?.status, 'pr');
      const prTitle = pr.title ? `: ${truncate(pr.title, 40)}` : '';
      contextParts.push(`🔀 <${pr.url}|${pr.label || 'PR'}>${prTitle} ${prStatusEmoji}${data.reviewChip}`);
    }
    if (contextParts.length > 0) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: this.safeMrkdwn(contextParts.join('  ·  ')) }],
      });
    }

    // Actions: 💬 스레드 + 📝 대화 기록 + ✕
    const actionElements: any[] = [];
    if (data.permalink) {
      actionElements.push({
        type: 'button',
        text: { type: 'plain_text', text: '💬 스레드', emoji: true },
        url: data.permalink,
        action_id: `open_thread_${sessionKey.substring(0, 8)}`,
      });
    }
    if (data.conversationUrl) {
      actionElements.push({
        type: 'button',
        text: { type: 'plain_text', text: '📝 기록', emoji: true },
        url: data.conversationUrl,
        action_id: `open_conv_${sessionKey.substring(0, 8)}`,
      });
    }
    if (showControls) {
      actionElements.push(this.buildTerminateAccessory(sessionKey, session, data.channelName, '✕'));
    }
    if (actionElements.length > 0) {
      blocks.push({ type: 'actions', elements: actionElements });
    }

    return blocks;
  }

  // ─── Minimal: context with activityEmoji+title+timeAgo+active link, actions [✕] ───
  private buildCardMinimal(
    index: number,
    sessionKey: string,
    session: ConversationSession,
    showControls: boolean,
    data: any,
    truncate: (s: string, max?: number) => string,
  ): any[] {
    const blocks: any[] = [];

    // Single context line: activityEmoji + title + timeAgo + active link
    const parts: string[] = [];
    parts.push(`${data.activityEmoji}*${session.title || '대화'}*`);
    parts.push(data.timeAgo);

    // Show the most relevant active link (issue first, then PR)
    if (session.links?.issue) {
      const issue = session.links.issue;
      const issueStatus = data.issueMeta?.status
        ? `${sessionUiManagerProviders.getStatusEmoji(data.issueMeta.status)}`
        : '';
      parts.push(`<${issue.url}|${issue.label || '이슈'}>${issueStatus}`);
    } else if (session.links?.pr) {
      const pr = session.links.pr;
      const prStatusEmoji = sessionUiManagerProviders.getStatusEmoji(data.prMeta?.status, 'pr');
      parts.push(`<${pr.url}|${pr.label || 'PR'}>${prStatusEmoji}${data.reviewChip}`);
    }

    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: this.safeMrkdwn(parts.join(' · ')) }] });

    // Actions: ✕ only
    if (showControls) {
      blocks.push({
        type: 'actions',
        elements: [this.buildTerminateAccessory(sessionKey, session, data.channelName, '✕')],
      });
    }

    return blocks;
  }

  /**
   * 전체 세션 현황 포맷팅
   */
  async formatAllSessions(): Promise<string> {
    const allSessions = this.claudeHandler.getAllSessions();
    const activeSessions: Array<{ key: string; session: ConversationSession }> = [];

    for (const [key, session] of allSessions.entries()) {
      if (session.sessionId) {
        activeSessions.push({ key, session });
      }
    }

    if (activeSessions.length === 0) {
      return '📭 *활성 세션 없음*\n\n현재 진행 중인 세션이 없습니다.';
    }

    const lines: string[] = [`🌐 *전체 세션 현황* (${activeSessions.length}개)`, ''];

    // 최근 활동 순 정렬
    activeSessions.sort((a, b) => b.session.lastActivity.getTime() - a.session.lastActivity.getTime());

    // 소유자별 그룹핑
    const sessionsByOwner = new Map<string, Array<{ key: string; session: ConversationSession }>>();
    for (const item of activeSessions) {
      const ownerId = item.session.ownerId;
      if (!sessionsByOwner.has(ownerId)) {
        sessionsByOwner.set(ownerId, []);
      }
      sessionsByOwner.get(ownerId)!.push(item);
    }

    for (const [ownerId, sessions] of sessionsByOwner.entries()) {
      const ownerName = sessions[0].session.ownerName || (await this.slackApi.getUserName(ownerId));
      lines.push(`👤 *${ownerName}* (${sessions.length}개 세션)`);

      for (const { session } of sessions) {
        const channelName = await this.slackApi.getChannelName(session.channelId);
        const timeAgo = MessageFormatter.formatTimeAgo(session.lastActivity);
        const expiresIn = MessageFormatter.formatExpiresIn(
          session.lastActivity,
          getSessionLifecycleDurations().sleepAfterMs,
        );
        const initiator =
          session.currentInitiatorName && session.currentInitiatorId !== session.ownerId
            ? ` | 🎯 ${session.currentInitiatorName}`
            : '';

        lines.push(
          `   • ${channelName}${session.threadTs ? ' (thread)' : ''} | 🕐 ${timeAgo}${initiator} | ⏳ ${expiresIn}`,
        );
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * 세션 종료 명령 처리
   */
  async handleTerminateCommand(
    sessionKey: string,
    userId: string,
    channel: string,
    threadTs: string,
    say: SayFn,
  ): Promise<void> {
    const session = this.claudeHandler.getSessionByKey(sessionKey);

    if (!session) {
      await say({
        text: `❌ 세션을 찾을 수 없습니다: \`${sessionKey}\`\n\n\`sessions\` 명령으로 활성 세션 목록을 확인하세요.`,
        thread_ts: threadTs,
      });
      return;
    }

    if (session.ownerId !== userId) {
      await say({
        text: `❌ 이 세션을 종료할 권한이 없습니다. 세션 소유자만 종료할 수 있습니다.`,
        thread_ts: threadTs,
      });
      return;
    }

    const success = this.claudeHandler.terminateSession(sessionKey);

    if (success) {
      const channelName = await this.slackApi.getChannelName(session.channelId);
      await say({
        text: `✅ 세션이 종료되었습니다.\n\n*채널:* ${channelName}\n*세션 키:* \`${sessionKey}\``,
        thread_ts: threadTs,
      });

      // 원래 스레드에도 알림 (다른 스레드인 경우)
      if (session.threadTs && session.threadTs !== threadTs) {
        try {
          await this.slackApi.postMessage(
            session.channelId,
            `🔒 *세션이 종료되었습니다*\n\n<@${userId}>에 의해 세션이 종료되었습니다. 새로운 대화를 시작하려면 다시 메시지를 보내주세요.`,
            { threadTs: session.threadTs },
          );
        } catch (error) {
          this.logger.warn('Failed to notify original thread about session termination', error);
        }
      }
    } else {
      await say({
        text: `❌ 세션 종료에 실패했습니다: \`${sessionKey}\``,
        thread_ts: threadTs,
      });
    }
  }

  /**
   * Deliver a session lifecycle notice into that session's own thread — or say
   * nothing at all.
   *
   * The sweeper fires these minutes to days after the session last spoke, so by
   * the time it runs the thread may be gone: an admin full-thread wipe, an admin
   * single-message delete that happened to hit the root, or a human deleting the
   * bot's thread card in Slack. `session.threadTs` keeps pointing at it either
   * way, and `chat.postMessage` does not object — it drops the dead `thread_ts`
   * and publishes the notice to the whole channel. That is the bug this guards.
   *
   * Every lifecycle notice comes through here, whether it is posted fresh or
   * edited into an earlier one. Both need the same gate. Editing looks harmless
   * because `chat.update` cannot create a new channel-root message — but it can
   * REWRITE one. A `warningMessageTs` recorded before this fix may itself be a
   * leaked channel-root message, and editing it would keep that public surface
   * alive under new text. When the anchor is gone, nothing is sent by any route.
   *
   * `unknown` is treated like `missing`: staying quiet costs one skipped notice,
   * guessing wrong costs a public channel post. An inconclusive probe never
   * mutates session state.
   *
   * Returns the ts of the surviving thread reply, or undefined when nothing was
   * (or could safely be) delivered.
   */
  private async deliverSessionLifecycleNotice(
    session: ConversationSession,
    text: string,
    options: { existingMessageTs?: string; blocks?: any[] } = {},
  ): Promise<string | undefined> {
    const { existingMessageTs, blocks } = options;
    const { channelId, threadTs } = session;

    if (!threadTs) {
      // No anchor was ever recorded, so there is no thread to speak into and a
      // post would go straight to the channel.
      this.logger.debug('Skipping session lifecycle notice: session has no thread anchor', { channelId });
      return undefined;
    }

    const rootState = await this.slackApi.getThreadRootState(channelId, threadTs);
    if (rootState !== 'exists') {
      this.logger.info('Skipping session lifecycle notice: thread root not usable', {
        channelId,
        threadTs,
        rootState,
        wouldHaveEdited: existingMessageTs ?? null,
      });
      return undefined;
    }

    if (existingMessageTs) {
      // The anchor is alive, so this ts is a reply beneath it: either posted by
      // an earlier gated call, or posted while the root was alive (a root cannot
      // come back once deleted, so a live root means this was never a leak).
      if (blocks) await this.slackApi.updateMessage(channelId, existingMessageTs, text, blocks);
      else await this.slackApi.updateMessage(channelId, existingMessageTs, text);
      return existingMessageTs;
    }

    const result = await this.slackApi.postMessage(channelId, text, { threadTs, blocks });

    // Only act on positive evidence. `threadTs` is meaningful when Slack echoed
    // the created message back (`echoedMessage`); if it did not, we know nothing
    // about how the message was threaded and must not delete it on a guess.
    if (result.ts && result.echoedMessage && result.threadTs !== threadTs) {
      // Slack accepted the call but did not thread it — the anchor died inside
      // the gap above. What we just created is a top-level channel message.
      this.logger.warn('Session lifecycle notice landed at channel root — reverting', {
        channelId,
        requestedThreadTs: threadTs,
        actualThreadTs: result.threadTs ?? null,
        postedTs: result.ts,
      });
      try {
        await this.slackApi.deleteMessage(channelId, result.ts);
      } catch (error) {
        this.logger.error('Failed to revert channel-root session lifecycle notice', {
          channelId,
          postedTs: result.ts,
          error,
        });
      }
      return undefined;
    }

    return result.ts;
  }

  /**
   * 세션 Sleep 전환 처리
   */
  async handleSessionSleep(session: ConversationSession): Promise<void> {
    const { sleepAfterMs, archiveAfterMs } = getSessionLifecycleDurations();
    const idle = MessageFormatter.formatLifecycleDuration(sleepAfterMs);
    const asleep = MessageFormatter.formatLifecycleDuration(archiveAfterMs);
    const sleepText = `💤 *세션이 Sleep 모드로 전환되었습니다*\n\n${idle} 동안 활동이 없어 세션이 Sleep 상태로 전환되었습니다.\n메시지를 보내면 다시 대화를 이어갈 수 있습니다.\n\n> Sleep 모드는 ${asleep} 동안 유지되며, 이후 자동으로 종료됩니다.`;

    // Add zzz emoji to thread
    const sessionKey = this.claudeHandler.getSessionKey(session.channelId, session.threadTs);
    await this.reactionManager?.setSessionExpired(sessionKey, session.channelId, session.threadTs);

    try {
      const delivered = await this.deliverSessionLifecycleNotice(session, sleepText, {
        existingMessageTs: session.warningMessageTs,
      });
      // #1031 ⑤ — the header says 💤 Sleep too. Only beneath a live thread root:
      // the notice gate above just proved it (undefined = root gone or unknown).
      if (delivered) this.renderThreadHeader?.(sessionKey);

      this.logger.info('Session transitioned to sleep', {
        userId: session.userId,
        channelId: session.channelId,
        threadTs: session.threadTs,
      });
    } catch (error) {
      this.logger.error('Failed to send session sleep message', error);
    }
  }

  /**
   * 세션 만료 경고 처리
   */
  async handleSessionWarning(
    session: ConversationSession,
    timeRemaining: number,
    existingMessageTs?: string,
  ): Promise<string | undefined> {
    const warningText = `⚠️ *세션 만료 예정*\n\n이 세션은 *${MessageFormatter.formatTimeRemaining(timeRemaining)}* 후에 만료됩니다.\n세션을 유지하려면 메시지를 보내주세요.`;

    try {
      return await this.deliverSessionLifecycleNotice(session, warningText, { existingMessageTs });
    } catch (error) {
      this.logger.error('Failed to send/update session warning message', error);
      return undefined;
    }
  }

  /**
   * #881 D1 — the idle clock restarted after an expiry warning was posted: that warning names an expiry that no
   * longer holds. Edit it in place (same gate as the warning itself: only beneath a live thread root).
   */
  async handleExpiryWarningCleared(session: ConversationSession, warningMessageTs: string): Promise<void> {
    try {
      // Blocks too: the 12h idle check carries buttons, and chat.update without blocks would keep them.
      await this.deliverSessionLifecycleNotice(session, EXPIRY_WARNING_CLEARED_TEXT, {
        existingMessageTs: warningMessageTs,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: EXPIRY_WARNING_CLEARED_TEXT } }],
      });
    } catch (error) {
      this.logger.warn('Failed to edit a stale session expiry warning', error);
    }
  }

  /**
   * 세션 만료 처리
   */
  async handleSessionExpiry(session: ConversationSession): Promise<void> {
    const asleep = MessageFormatter.formatLifecycleDuration(getSessionLifecycleDurations().archiveAfterMs);
    const expiryText = `🔒 *세션이 종료되었습니다*\n\nSleep 모드가 ${asleep} 경과하여 세션이 종료되었습니다.\n새로운 대화를 시작하려면 다시 메시지를 보내주세요.`;

    // Add zzz emoji (may already be there from sleep transition)
    const sessionKey = this.claudeHandler.getSessionKey(session.channelId, session.threadTs);
    await this.reactionManager?.setSessionExpired(sessionKey, session.channelId, session.threadTs);

    try {
      await this.deliverSessionLifecycleNotice(session, expiryText, {
        existingMessageTs: session.warningMessageTs,
      });

      this.logger.info('Session expired', {
        userId: session.userId,
        channelId: session.channelId,
        threadTs: session.threadTs,
      });
    } catch (error) {
      this.logger.error('Failed to send session expiry message', error);
    }
  }

  /**
   * Build action buttons for Jira transitions and PR merge for a session.
   * Fetches Jira transitions and GitHub PR details in parallel.
   * Returns empty array if no actions are available.
   */
  private async buildSessionActionButtons(sessionKey: string, session: ConversationSession): Promise<any[]> {
    const elements: any[] = [];
    const keyPrefix = sessionKey.substring(0, 8);

    try {
      // Fetch Jira transitions and PR details in parallel
      const [jiraTransitions, prDetails] = await Promise.all([
        this.fetchJiraTransitionsForSession(session),
        this.fetchPRDetailsForSession(session),
      ]);

      // Jira transition buttons (max 3 to leave room for merge button)
      if (jiraTransitions.length > 0) {
        const issueKey =
          session.links?.issue?.label ||
          sessionUiManagerProviders.extractJiraKey(session.links?.issue?.url || '') ||
          '';
        const maxTransitions = prDetails && sessionUiManagerProviders.isPRMergeable(prDetails) ? 3 : 4;

        for (const transition of jiraTransitions.slice(0, maxTransitions)) {
          const isDone = transition.to.statusCategory === 'done';
          const button: any = {
            type: 'button',
            text: {
              type: 'plain_text',
              text: `${isDone ? '✅ ' : ''}${transition.name}`,
              emoji: true,
            },
            value: JSON.stringify({
              sessionKey,
              issueKey,
              transitionId: transition.id,
              transitionName: transition.name,
            }),
            action_id: `jira_transition_${transition.id}_${keyPrefix}`,
          };
          if (isDone) {
            button.style = 'primary';
          }
          elements.push(button);
        }
      }

      // PR merge button
      if (prDetails && sessionUiManagerProviders.isPRMergeable(prDetails) && session.links?.pr) {
        const prLabel = session.links.pr.label || 'PR';
        elements.push({
          type: 'button',
          text: {
            type: 'plain_text',
            text: '🔀 Merge',
            emoji: true,
          },
          style: 'primary',
          value: JSON.stringify({
            sessionKey,
            prUrl: session.links.pr.url,
            prLabel,
            headBranch: prDetails.head,
            baseBranch: prDetails.base,
          }),
          action_id: `merge_pr_${keyPrefix}`,
          confirm: {
            title: {
              type: 'plain_text',
              text: 'PR 머지',
            },
            text: {
              type: 'mrkdwn',
              text: `*${prLabel}*을(를) 머지하시겠습니까?\n\n\`${prDetails.head}\` → \`${prDetails.base}\`\n\n_Squash merge로 진행되며, 머지 후 소스 브랜치가 삭제됩니다._`,
            },
            confirm: {
              type: 'plain_text',
              text: '머지',
            },
            deny: {
              type: 'plain_text',
              text: '취소',
            },
          },
        });
      }
    } catch (error) {
      this.logger.warn('Failed to build session action buttons', { sessionKey, error });
    }

    // Slack allows max 5 elements per actions block
    return elements.slice(0, 5);
  }

  private async fetchJiraTransitionsForSession(session: ConversationSession): Promise<JiraTransition[]> {
    if (!session.links?.issue || session.links.issue.provider !== 'jira') return [];
    const issueKey =
      session.links.issue.label || sessionUiManagerProviders.extractJiraKey(session.links.issue.url || '');
    if (!issueKey) return [];
    return sessionUiManagerProviders.fetchJiraTransitions(issueKey);
  }

  private async fetchPRDetailsForSession(session: ConversationSession): Promise<GitHubPRDetails | undefined> {
    if (!session.links?.pr || session.links.pr.provider !== 'github') return undefined;
    return sessionUiManagerProviders.fetchGitHubPRDetails(session.links.pr);
  }

  /**
   * Format activity state as emoji prefix for session display.
   * working → ⚙️, waiting → ✋, idle/undefined → empty string
   */
  private formatActivityEmoji(state?: ActivityState): string {
    switch (state) {
      case 'working':
        return '⚙️ ';
      case 'waiting':
        return '✋ ';
      default:
        return '';
    }
  }

  /**
   * Extract repository name from session data.
   * Priority: 1) GitHub PR/Issue URL → org/repo, 2) workingDirectory → last path component, 3) '_기타_'
   */
  private extractRepoName(session: ConversationSession): string {
    // Try GitHub URL from links
    const githubUrl = session.links?.pr?.url || session.links?.issue?.url;
    if (githubUrl) {
      const match = githubUrl.match(/github\.com\/([^/]+\/[^/]+)/);
      if (match) return match[1];
    }

    // Fallback to working directory last path component
    if (session.workingDirectory) {
      const parts = session.workingDirectory.replace(/\/+$/, '').split('/');
      const lastPart = parts[parts.length - 1];
      if (lastPart) return lastPart;
    }

    return '_기타_';
  }

  /**
   * 12시간 유휴 세션 확인 메시지 처리
   */
  async handleIdleCheck(
    session: ConversationSession,
    timeRemaining: number,
    existingMessageTs?: string,
  ): Promise<string | undefined> {
    const sessionKey = this.claudeHandler.getSessionKey(session.channelId, session.threadTs);

    // 12h idle check (when more than 10 minutes remain = not yet at final warning stage)
    if (timeRemaining > 60 * 60 * 1000) {
      // Add idle emoji to thread
      await this.reactionManager?.setSessionIdle(sessionKey);
      const blocks = [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `💤 *세션 활동 확인*\n\n이 세션이 12시간 이상 비활성 상태입니다.\n작업이 완료되었나요?`,
          },
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: {
                type: 'plain_text',
                text: '✅ 종료',
                emoji: true,
              },
              style: 'danger',
              value: sessionKey,
              action_id: 'idle_close_session',
            },
            {
              type: 'button',
              text: {
                type: 'plain_text',
                text: '🔄 유지',
                emoji: true,
              },
              value: sessionKey,
              action_id: 'idle_keep_session',
            },
          ],
        },
      ];

      try {
        // Gated like every other lifecycle notice — and this is the one that
        // matters most. WARNING_INTERVALS starts at 12h, which is above the 1h
        // idle-check threshold, so this is the FIRST notice every session gets.
        // Posted ungated against a dead anchor it lands in the channel, and its
        // ts then becomes session.warningMessageTs — which the sleep notice
        // later edits, dragging the leak forward into a second message.
        return await this.deliverSessionLifecycleNotice(session, '💤 세션 활동 확인', { blocks });
      } catch (error) {
        this.logger.error('Failed to send idle check message', error);
        return undefined;
      }
    }

    // Fallback to regular warning for shorter time remaining
    return this.handleSessionWarning(session, timeRemaining, existingMessageTs);
  }

  /**
   * 서버 종료 시 모든 세션에 알림.
   *
   * For every session this method touches, it stamps
   * `shutdownNotificationSent=true`, `wasWorkingAtShutdown` (snapshot of
   * `activityState === 'working'` at shutdown start, unless a person stopped
   * the session since its turn began — `stoppedByPersonSinceTurnStart`) and
   * `shutdownNotifiedAt` on the in-memory session BEFORE awaiting the
   * Slack postMessage. The caller (`index.ts` cleanup handler) runs
   * `saveSessions()` immediately afterwards, so these markers reach
   * disk. On the next startup, `loadSessions()` uses them to send a
   * symmetric restart notification to the same set (and to fire
   * auto-resume only for sessions that were truly working — independent
   * of whatever `activityState` got persisted, which can be stale
   * because `setActivityState('working')` does NOT save).
   *
   * The pre-await stamp closes two races that bit a real incident
   * (team-host 2026-05-15T07:31:14Z, see PR description for log evidence):
   *
   *   1. *activityState flip during await.* While `await postMessage`
   *      yielded to the event loop, in-flight Claude SDK turns
   *      delivered their final result and transitioned `activityState`
   *      to `'idle'`. The old code captured `wasWorking` AFTER the
   *      await, so every notified session ended up with
   *      `wasWorking:false` even when it was demonstrably running
   *      tools at shutdown time.
   *   2. *5-second `Promise.race` cutoff in cleanup().* With ~60
   *      sessions and ~300ms Slack roundtrip each, the parent cleanup
   *      timer fires before the bulk of postMessage promises resolve.
   *      The old "stamp on success" ordering meant ~49 sessions never
   *      got marked, then `loadSessions` saw stale
   *      `activityState:'idle'` and silently dropped them from the
   *      recovery batch.
   *
   * Failures (channel deleted, etc.) clear the optimistic stamp in the
   * catch branch so the prior "do not mark on failure" invariant
   * (covered by `restart-notification-symmetry.test.ts`) still holds.
   */
  async notifyShutdown(): Promise<void> {
    await this.postShutdownNotices(this.stampShutdown().stamps);
  }

  /**
   * The synchronous half of {@link notifyShutdown}: the stamps on every session it will tell, and nothing awaited.
   * The host saves right after it, BEFORE {@link postShutdownNotices}: the posts go one by one through the Slack
   * rate limiter, and the supervisor SIGKILLs the daemon 4 s after SIGTERM — with enough sessions the save after
   * the posts never ran, no stamp reached disk, and the next boot read the deploy as an unclean end (2026-12-01).
   * The host runs it first of all in its shutdown (`SlackHandler.stampShutdownAndSave`); `undo` puts every field back
   * when that shutdown does not go through.
   */
  stampShutdown(): ShutdownStamping {
    const sessions = this.claudeHandler.getAllSessions();
    const stamped: ShutdownStamp[] = [];
    const restore: Array<() => void> = [];
    for (const [key, session] of sessions.entries()) {
      // An Eagle incident thread is read only by the eagle-eye poller: no
      // notice, and none of the stamps below — the restart side settles an
      // incident attempt from its own markers. A working attempt whose
      // conclusion is not posted owes Eagle a result; record it whether or not
      // the run has an SDK session id yet (a retry's handover clears it).
      // Structural access: this package's session type predates the incident fields.
      const incident = session as {
        incidentRequest?: { attempt_id?: unknown };
        incidentAttemptPublishedId?: string;
        incidentResultOwedId?: string;
      };
      if (incident.incidentRequest) {
        const attemptId = incident.incidentRequest.attempt_id;
        if (
          typeof attemptId === 'string' &&
          session.activityState !== 'idle' &&
          incident.incidentAttemptPublishedId !== attemptId
        ) {
          const owedBefore = incident.incidentResultOwedId;
          incident.incidentResultOwedId = attemptId;
          restore.push(() => {
            incident.incidentResultOwedId = owedBefore;
          });
        }
        continue;
      }
      if (session.sessionId) {
        // Snapshot wasWorking BEFORE any await. The event loop will run
        // many other turns between here and when postMessage resolves;
        // reading `session.activityState` after the await would see a
        // (very likely) post-completion 'idle' state.
        // A session a person stopped since its turn began is not working, whatever its state still says.
        const wasWorkingSnapshot = session.activityState === 'working' && !stoppedByPersonSinceTurnStart(session);
        // Stamp the recovery marker optimistically: the caller saves before
        // the posts; a post that fails clears it again (the caller's final
        // save writes that).
        const before = {
          sent: session.shutdownNotificationSent,
          at: session.shutdownNotifiedAt,
          working: session.wasWorkingAtShutdown,
        };
        session.shutdownNotificationSent = true;
        session.shutdownNotifiedAt = Date.now();
        session.wasWorkingAtShutdown = wasWorkingSnapshot;
        restore.push(() => {
          session.shutdownNotificationSent = before.sent;
          session.shutdownNotifiedAt = before.at;
          session.wasWorkingAtShutdown = before.working;
        });
        stamped.push({ key, session, wasWorking: wasWorkingSnapshot });
      }
    }
    return {
      stamps: stamped,
      undo: () => {
        for (const put of restore) put();
      },
    };
  }

  /**
   * The posting half of {@link notifyShutdown}: tell each session that was WORKING at the stamp, bounded at 5 s.
   * Every session with a model session is stamped (the next boot reads a graceful stop from them); only a cut turn
   * is worth a message — a busy host posted into ~290 idle threads on each deploy (2026-12-01).
   */
  async postShutdownNotices(stamped: ShutdownStamp[]): Promise<void> {
    const shutdownText = `🔄 *서버 재시작 중*\n\n서버가 재시작됩니다. 잠시 후 다시 대화를 이어갈 수 있습니다.\n세션이 저장되었으므로 서버 재시작 후에도 대화 내용이 유지됩니다.`;
    const notifyPromises = stamped
      .filter((s) => s.wasWorking)
      .map(async ({ key, session, wasWorking }) => {
        try {
          await this.slackApi.postMessage(session.channelId, shutdownText, {
            threadTs: session.threadTs,
          });
          this.logger.debug('Sent shutdown notification', {
            sessionKey: key,
            channel: session.channelId,
            wasWorking,
          });
        } catch (error) {
          // Channel inaccessible (deleted, restricted, etc.). Clear
          // the optimistic stamp so loadSessions doesn't send a
          // restart message the user can't see, and so auto-resume
          // doesn't fire into a dead channel.
          session.shutdownNotificationSent = false;
          session.shutdownNotifiedAt = undefined;
          session.wasWorkingAtShutdown = false;
          this.logger.error('Failed to send shutdown notification', {
            sessionKey: key,
            error,
          });
        }
      });

    if (notifyPromises.length > 0) {
      this.logger.info(`Sending shutdown notifications to ${notifyPromises.length} sessions`);
      await Promise.race([Promise.all(notifyPromises), new Promise((resolve) => setTimeout(resolve, 5000))]);
    }
  }
}
