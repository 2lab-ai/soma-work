import { setStreamExecutorProviders } from '@soma/slack/pipeline/stream-executor';
import { parseModelCommandRunResponse } from 'somalib/model-commands/result-parser';
import { TurnResultCollector } from '../../agent-session/turn-result-collector.js';
import { getChannelDescription } from '../../channel-description-cache';
import { getChannel } from '../../channel-registry';
import {
  fetchClaudeStatus,
  formatStatusForSlack,
  isApiLikeError as rootIsApiLikeError,
  shouldShowStatusBlock,
} from '../../claude-status-fetcher';
import { config } from '../../config';
import {
  broadcastSessionUpdate,
  captureUserMedia,
  createConversation,
  recordAssistantTurn,
  recordCompactResult,
  recordExecutiveSummaryTurn,
  recordUserTurn,
  scheduleLiveSessionUpdate,
} from '../../conversation';
import { scheduleLinkDerivedTitleRefresh } from '../../conversation/link-derived-title';
import { Logger } from '../../logger';
import { isMidThreadMention } from '../../mcp-config-builder';
import { captureTurnEpisodic } from '../../memory-auto-capture';
import { getMetricsEmitter } from '../../metrics/event-emitter';
import {
  classifyOneMUnavailable,
  hasOneMSuffix,
  isOneMContextUnavailableSignal,
  resolveContextWindow,
  stripOneMSuffix,
} from '../../metrics/model-registry';
import { interceptToolResults } from '../../metrics/tool-result-interceptor';
import { leaveOfTurn, recordProjectTask } from '../../projects/task';
import { projectMembershipOf } from '../../projects/turn';
import { checkAndSchedulePendingCompact } from '../../session/compact-threshold-checker';
import { buildCompactionContext, snapshotFromSession } from '../../session/compaction-context-builder';
import type { ConversationSession as RootSession } from '../../types';
import { coerceToAvailableModel, MODEL_ALIASES, userSettingsStore } from '../../user-settings-store';
import { postCompactCompleteIfNeeded, postCompactStartingIfNeeded } from '../hooks/compact-hooks';
import { composeExecutiveSummaryMarkdown, parseExecutiveSummary } from '../summary-service';
import { captureUserActionToolResults } from '../user-action-host';

const providerLogger = new Logger('StreamExecutorProviders');

setStreamExecutorProviders({
  parseModelCommandRunResponse,
  // Tasks for the human (instruct_user): stored on the session, own Slack card, dashboard push.
  captureUserActions: async ({ slackApi, persistAndBroadcast, ...rest }) => {
    await captureUserActionToolResults({
      ...rest,
      session: rest.session as any,
      deps: { slackApi, persistAndBroadcast },
    });
  },
  createTurnResultCollector: () => new TurnResultCollector(),
  getChannelDescription,
  getChannel,
  fetchClaudeStatus,
  formatStatusForSlack,
  isApiLikeError: (error) => rootIsApiLikeError(error as any),
  shouldShowStatusBlock,
  createConversation,
  recordAssistantTurn,
  recordUserTurn,
  // Dashboard SSOT 2026-10-27 T2 — fire-and-forget; a failed write is logged.
  recordCompactResult: (conversationId, result) => {
    recordCompactResult(conversationId, result).catch((error) =>
      providerLogger.warn('recordCompactResult failed', { conversationId, error: (error as Error)?.message }),
    );
  },
  captureUserMedia,
  // A project's task leaves nothing in its owner's personal memory: its project keeps the task's own record, with what
  // the turn ended on as its result.
  captureMemoryTurn: (userId, userText, assistantText, session, sessionKey, lastShownText) => {
    const task = session as unknown as RootSession;
    leaveOfTurn(task, sessionKey, lastShownText, () => captureTurnEpisodic(userId, userText, assistantText));
  },
  scheduleLinkDerivedTitleRefresh,
  isMidThreadMention,
  getMetricsEmitter: () => getMetricsEmitter() as any,
  classifyOneMUnavailable,
  hasOneMSuffix,
  isOneMContextUnavailableSignal,
  resolveContextWindow,
  stripOneMSuffix,
  interceptToolResults,
  checkAndSchedulePendingCompact,
  buildCompactionContext,
  snapshotFromSession: (session) => snapshotFromSession(session as any),
  coerceToAvailableModel,
  userSettingsStore,
  // Auto fallback compact model (default `opus[1m]`). Aliases are resolved
  // here so the packages/slack layer receives a canonical model id; unknown
  // values pass through and are coerced (→ DEFAULT_MODEL) at the use site.
  getAutoFallbackCompactModel: () => {
    const raw = config.claude.autoFallbackCompactModel;
    return MODEL_ALIASES[raw.trim().toLowerCase()] ?? raw;
  },
  postCompactCompleteIfNeeded,
  postCompactStartingIfNeeded,
});

/**
 * An Executive Summary landed, minutes after its turn: the whole document goes in the dashboard's chat (지시와 답변), a
 * project's task takes the first line of its TL;DR as the result, and the card is pushed (the session now holds the
 * TL;DR). The summary is gone with its owner's next message, before any other record is taken.
 */
export function recordExecutiveSummary(
  session: RootSession | undefined,
  sessionKey: string,
  conversationId: string | undefined,
  text: string,
): void {
  if (conversationId) {
    recordExecutiveSummaryTurn(conversationId, composeExecutiveSummaryMarkdown(text), parseExecutiveSummary(text).tldr);
  }
  // Of a turn of another project, when the task was moved meanwhile, this one's record is not told.
  const now = projectMembershipOf(session?.taskId);
  const { endedInProject: its = '' } = session ?? {};
  if (!its || now?.kind !== 'project' || now.project.id === its) recordProjectTask(session, sessionKey);
  scheduleLiveSessionUpdate(sessionKey);
  // #829 — the summary may have moved the card between DONE and NEEDS YOU (its ⚠️ follow-up): a card
  // patch keeps the card in its column, so the board is pushed too.
  broadcastSessionUpdate();
}

export * from '@soma/slack/pipeline/stream-executor';
