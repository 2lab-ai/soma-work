import type { CommandContext, CommandResult as RoutedResult } from '@soma/slack/commands/command-router';
import type { FollowupQueueView } from '@soma/slack/followup-queue-blocks';
import type { ClaudeHandler } from '../../claude-handler';
import type { McpManager } from '../../mcp-manager';
import type { WorkflowType } from '../../types';
import type { UserSettingsStore } from '../../user-settings-store';
import type { WorkingDirectoryManager } from '../../working-directory-manager';
import type { ContextWindowManager } from '../context-window-manager';
import type { ReactionManager } from '../reaction-manager';
import type { RequestCoordinator } from '../request-coordinator';
import type { SessionUiManager } from '../session-manager';
import type { SlackApiHelper } from '../slack-api-helper';

export type {
  CommandContext,
  DeferredSkillFire,
  GoalOpening,
  GoalOpeningAdmission,
  PostEphemeralFn,
  SayFn,
} from '@soma/slack/commands/command-router';

/**
 * Dependencies injected into command handlers
 */
export interface CommandDependencies {
  workingDirManager: WorkingDirectoryManager;
  mcpManager: McpManager;
  claudeHandler: ClaudeHandler;
  sessionUiManager: SessionUiManager;
  requestCoordinator: RequestCoordinator;
  slackApi: SlackApiHelper;
  reactionManager: ReactionManager;
  contextWindowManager: ContextWindowManager;
  // Compaction Tracking (#617): required by /compact-threshold handler for per-user persistence.
  userSettingsStore: UserSettingsStore;
  /**
   * Live follow-up queue view for a session key (A40 `queue`/`큐`). Optional:
   * only the host wires it (`slack-handler.ts` passes its own
   * `getFollowupView`), and a router built without it answers "대기 중인
   * 메시지가 없습니다" rather than failing.
   */
  getFollowupView?: (sessionKey: string) => FollowupQueueView | undefined;
}

/** The router's result, with what only the bot's own handlers say. */
export interface CommandResult extends RoutedResult {
  /** If set, skip dispatch and force this workflow for the next stream execution */
  forceWorkflow?: WorkflowType;
  /**
   * Set when the command consumed the message but parked it behind a user
   * decision (cross-user `$skill` awaiting the owner's permission). The
   * dispatch outcome is then `blocked` (item `uncertain`), not `safe`.
   */
  awaitingPermission?: boolean;
  /**
   * #1304 — the message was handed to an environment user and its run is under way in a new thread
   * (`SkillForceHandler.runAsEnvironmentUser`). `finished` settles (never rejects) once that run ends, after the `⏹`
   * or `❌` line went to the requester's thread. A typed message ignores it; a model's RUN_ENV_SKILL wakes its
   * session with it.
   */
  environmentRun?: { owner: string; finished: Promise<EnvironmentRunEnd> };
}

/** How an environment user's run ended: its thread, or why it did not run. */
export type EnvironmentRunEnd = { ok: true; rootTs: string; link: string } | { ok: false; reason: string };

/**
 * Command handler interface
 */
export interface CommandHandler {
  /**
   * Check if this handler can process the given text.
   *
   * `userId` is optional and only consulted by handlers that need it
   * (e.g. {@link import('./skill-force-handler').SkillForceHandler} probes
   * `DATA_DIR/{userId}/skills/...` for user-scoped bare `$skill` resolution).
   * Existing handlers ignoring the parameter remain backward compatible.
   */
  canHandle(text: string, userId?: string): boolean;

  /**
   * Execute the command
   */
  execute(ctx: CommandContext): Promise<CommandResult>;
}
