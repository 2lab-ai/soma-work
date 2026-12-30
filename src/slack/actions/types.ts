import type { ClaudeHandler } from '../../claude-handler';
import type { McpManager } from '../../mcp-manager';
import type { UserChoiceQuestion } from '../../types';
import type { CompletionMessageTracker } from '../completion-message-tracker';
import type { ReactionManager } from '../reaction-manager';
import type { RequestCoordinator } from '../request-coordinator';
import type { SessionUiManager } from '../session-manager';
import type { SlackApiHelper } from '../slack-api-helper';
import type { ThreadPanel } from '../thread-panel';
import type { PendingInstructionConfirmStore } from './pending-instruction-confirm-store';

export interface MessageEvent {
  user: string;
  channel: string;
  thread_ts?: string;
  ts: string;
  text?: string;
  /** #1474 — the owner's answer to a question the model asked (`pipeline/types.ts` MessageEvent.questionAnswer). */
  questionAnswer?: true;
  /** An answer held for the owner: the question it is to (`pipeline/types.ts` MessageEvent.answersAsk). */
  answersAsk?: string;
  /** Z 2026-11-27 — host-set only: an admin's dashboard answer in 관리자 모드 (`pipeline/types.ts` routeContext). */
  routeContext?: { adminModeInstruction?: true; [field: string]: unknown };
}

export type MessageHandler = (event: MessageEvent, say: SayFn) => Promise<void>;
export type SayFn = (args: any) => Promise<any>;
export type RespondFn = (args: any) => Promise<any>;

export interface PendingChoiceFormData {
  formId: string;
  sessionKey: string;
  channel: string;
  threadTs: string;
  messageTs: string;
  questions: UserChoiceQuestion[];
  selections: Record<string, { choiceId: string; label: string }>;
  createdAt: number;
  /** Turn id that owns this form. Click handlers use it to classify stale
   * versus live clicks. Undefined is retained for older persisted forms. */
  turnId?: string;
  /**
   * Submission lock for hero "Submit All Recommended" — set to true while
   * `completeMultiChoiceForm` is in flight. Cross-surface lock (Slack ↔ dashboard).
   */
  submitting?: boolean;
}

export interface ActionHandlerContext {
  slackApi: SlackApiHelper;
  claudeHandler: ClaudeHandler;
  sessionManager: SessionUiManager;
  messageHandler: MessageHandler;
  reactionManager?: ReactionManager;
  threadPanel?: ThreadPanel;
  requestCoordinator?: RequestCoordinator;
  completionMessageTracker?: CompletionMessageTracker;
  mcpManager?: McpManager;
  /**
   * Shared store for deferred instruction writes awaiting user y/n.
   * Optional because minimal test harnesses may omit it — in that case
   * the ActionHandlers class constructs its own empty instance so unit
   * tests don't crash, but the confirm handler will never find entries.
   */
  pendingInstructionConfirmStore?: PendingInstructionConfirmStore;
}
