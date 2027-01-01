import type { App } from '@slack/bolt';
import { Logger } from '@soma/common/logger';
import { SAFEGUARD_ADMIN_RETRY_ACTION } from '../safeguard';
import { TURN_DISMISS_ACTION_ID, TURN_FEEDBACK_ACTION_ID } from '../turn-feedback-block-builder';
import { TurnFeedbackStore } from '../turn-feedback-store';
import { type PendingChoiceFormData, PendingFormStore } from './pending-form-store';
import { PendingInstructionConfirmStore } from './pending-instruction-confirm-store';

export type { PendingChoiceFormData } from './pending-form-store';
export { PendingFormStore } from './pending-form-store';
export { PendingInstructionConfirmStore } from './pending-instruction-confirm-store';

export interface MessageEvent {
  user: string;
  channel: string;
  thread_ts?: string;
  ts: string;
  text?: string;
}

export type MessageHandler = (event: MessageEvent, say: SayFn) => Promise<void>;
export type SayFn = (args: any) => Promise<any>;
export type RespondFn = (args: any) => Promise<any>;
export type ViewAck = (response?: any) => Promise<void>;

export interface SlackApiForActions {
  updateMessage(channel: string, ts: string, text: string, blocks?: any[]): Promise<unknown>;
  deleteMessage(channel: string, ts: string): Promise<unknown>;
  openDmChannel?(userId: string): Promise<string>;
  postMessage?(channel: string, text: string, options?: any): Promise<{ ts?: string } | undefined>;
  deleteThreadBotMessages?(
    channel: string,
    threadTs: string,
    options?: {
      excludeTs?: string[];
      onProgress?: (progress: { deleted: number; total: number }) => unknown;
    },
  ): Promise<{ total: number; deleted: number }>;
  [key: string]: any;
}

export interface ActionHandlerContext {
  slackApi: SlackApiForActions;
  claudeHandler: any;
  sessionManager: any;
  messageHandler: MessageHandler;
  reactionManager?: any;
  threadPanel?: any;
  requestCoordinator?: any;
  completionMessageTracker?: any;
  mcpManager?: any;
  pendingInstructionConfirmStore?: PendingInstructionConfirmStore;
}

export interface ActionHandlersStores {
  formStore: PendingFormStore;
  pendingInstructionConfirmStore: PendingInstructionConfirmStore;
  turnFeedbackStore: TurnFeedbackStore;
}

export interface ZTopicRegistryLike {
  topics(): string[];
}

export interface ActionHandlerDelegates {
  permissionHandler: {
    handleApprove(body: any, respond: RespondFn): Promise<void>;
    handleDeny(body: any, respond: RespondFn): Promise<void>;
    handleExplain(body: any, respond: RespondFn): Promise<void>;
    handleApproveDisableRule(body: any, respond: RespondFn): Promise<void>;
    handleApproveConfirmed(body: any, respond: RespondFn): Promise<void>;
  };
  sessionHandler: {
    handleTerminateSession(body: any, respond: RespondFn): Promise<void>;
    handleRefreshSessions(body: any, respond: RespondFn): Promise<void>;
    handleCloseConfirm(body: any, respond: RespondFn): Promise<void>;
    handleCloseCancel(body: any, respond: RespondFn): Promise<void>;
    handleIdleClose(body: any, respond: RespondFn): Promise<void>;
    handleIdleKeep(body: any, respond: RespondFn): Promise<void>;
  };
  compactHandler: {
    handleConfirm(body: any, respond: RespondFn): Promise<void>;
    handleCancel(body: any, respond: RespondFn): Promise<void>;
  };
  choiceHandler: {
    handleUserChoice(body: any): Promise<void>;
    handleMultiChoice(body: any): Promise<void>;
    handleEditChoice(body: any): Promise<void>;
    handleFormSubmit(body: any): Promise<void>;
    handleFormReset(body: any): Promise<void>;
    handleSubmitAllRecommended(body: any): Promise<void>;
    /** `opts.adminMode` (Z 2026-11-27): a signed-in admin in 관리자 모드 answered — no owner approval. */
    handleChoiceFromDashboard(
      sessionKey: string,
      choiceId: string,
      label: string,
      question: string,
      userId: string,
      opts?: DashboardAnswerOptions,
    ): Promise<void>;
    handleMultiChoiceFromDashboard(
      sessionKey: string,
      selections: Record<string, { choiceId: string; label: string }>,
      userId: string,
      opts?: DashboardAnswerOptions,
    ): Promise<void>;
    handleSubmitRecommendedFromDashboard(
      sessionKey: string,
      userId: string,
      opts?: DashboardAnswerOptions,
    ): Promise<void>;
    /** #1474 — a typed reply answered the session's question: its forms leave the store, remembered answered. */
    takeAnsweredForms?(sessionKey: string, questionFormIds?: readonly string[]): number;
    /** #1474 — was any of these forms of the session answered (taken by an answer)? */
    formsAnswered?(sessionKey: string, formIds: readonly string[]): boolean;
  };
  formHandler: {
    handleCustomInputSingle(body: any, client: any): Promise<void>;
    handleCustomInputMulti(body: any, client: any): Promise<void>;
    handleCustomInputSubmit(body: any, view: any): Promise<void>;
  };
  jiraHandler: { handleTransition(body: any, respond: RespondFn): Promise<void> };
  prHandler: { handleMerge(body: any, respond: RespondFn): Promise<void> };
  actionPanelHandler: { handleAction(body: any, respond: RespondFn): Promise<void> };
  channelRouteHandler: {
    handleMove(body: any, respond: RespondFn): Promise<void>;
    handleStop(body: any, respond: RespondFn): Promise<void>;
    handleStay(body: any, respond: RespondFn): Promise<void>;
  };
  userAcceptanceHandler: {
    handleAccept(body: any, respond: RespondFn): Promise<void>;
    handleDeny(body: any, respond: RespondFn): Promise<void>;
  };
  autoskillActionHandler: { handleAction(body: any, respond: RespondFn, client: any): Promise<void> };
  autoskillAddSubmitHandler: { handleSubmit(ack: ViewAck, body: any, client: any): Promise<void> };
  /** Cron management card (model/target/mode selects, run/edit/delete buttons). */
  cronActionHandler: { handleAction(body: any, respond: RespondFn, client?: any): Promise<void> };
  /** Cron edit modal submit (name/schedule/channel/prompt). */
  cronEditSubmitHandler: { handleSubmit(ack: ViewAck, body: any): Promise<void> };
  /** Owner-facing buttons of the `cron run` permission prompt (once/always/deny). */
  cronRunPermissionHandler: { handleAction(body: any, respond: RespondFn): Promise<void> };
  /**
   * #767 — the owner's DM buttons for an instruction someone else sent into
   * their work thread (approve / this session / this person always / deny).
   * Optional for older delegate providers.
   */
  instructionApprovalHandler?: { handleAction(body: any, respond: RespondFn): Promise<void> };
  /**
   * SSOT 2026-11-12 — the sender's DM buttons for an instruction given in a source thread: run it as a new task
   * (a new work thread) or cancel. Optional for older delegate providers.
   */
  sourceThreadNewTaskHandler?: { handleAction(body: any, respond: RespondFn): Promise<void> };
  userSkillMenuHandler: { handleAction(body: any, respond: RespondFn, client: any): Promise<void> };
  userSkillPermissionHandler: { handleAction(body: any, respond: RespondFn, client: any): Promise<void> };
  /** Admin-facing buttons of the environment-skill permission prompt (once/always/all/deny). */
  envSkillPermissionHandler: { handleAction(body: any, respond: RespondFn): Promise<void> };
  /** Admin-facing buttons of the secret-use card (secret-access WU2): accept here / deny / always accept. */
  secretUseHandler?: { handleAction(body: any, respond: RespondFn): Promise<void> };
  userSkillEditSubmitHandler: { handleSubmit(ack: ViewAck, body: any, client: any): Promise<void> };
  userSkillRenameSubmitHandler: { handleSubmit(ack: ViewAck, body: any, client: any): Promise<void> };
  userSkillDeleteSubmitHandler: { handleSubmit(ack: ViewAck, body: any, client: any): Promise<void> };
  usageCardHandler: { handleTabClick(body: any, client: any, respond: RespondFn): Promise<void> };
  mcpToolPermissionHandler: {
    handleApprove(body: any, respond: RespondFn): Promise<void>;
    handleDeny(body: any, respond: RespondFn): Promise<void>;
  };
  /**
   * Admin 승인 / 거절 on a bot-message delete request (#623) — the decision the
   * dashboard's admin approvals share. Optional for older delegate providers,
   * which keep the inline handlers below.
   */
  botDeleteHandler?: {
    handleApprove(body: any, respond: RespondFn): Promise<void>;
    handleReject(body: any, respond: RespondFn): Promise<void>;
  };
  pluginUpdateHandler: {
    handleIgnore(body: any, respond: RespondFn): Promise<void>;
    handleForceUpdate(body: any, respond: RespondFn): Promise<void>;
  };
  instructionConfirmHandler: {
    handleYes(body: any, respond: RespondFn): Promise<void>;
    handleNo(body: any, respond: RespondFn): Promise<void>;
  };
  feedbackHandler: { handleFeedback(body: any, respond: RespondFn): Promise<void> };
  dismissHandler: { handleDismiss(body: any, respond: RespondFn): Promise<void> };
  /** ✅ 완료했어요 / ❌ 안 됐어요 on a user-action card (`instruct_user`). Optional for older delegate providers. */
  userActionHandler?: { handleResolve(body: any, respond: RespondFn): Promise<void> };
  /** The admin unlock button on a "세이프가드 에러" notice. Optional for older delegate providers. */
  safeguardHandler?: { handleAdminRetry(body: any, respond: RespondFn): Promise<void> };
  goalHandler: {
    handleDelete(body: any, respond: RespondFn): Promise<void>;
    handlePause(body: any, respond: RespondFn): Promise<void>;
    handleResume(body: any, respond: RespondFn): Promise<void>;
    handleUpdate(body: any, respond: RespondFn, client: any): Promise<void>;
    handleUpdateSubmit(ack: ViewAck, body: any, client: any): Promise<void>;
    handleContinueDm(body: any, respond: RespondFn): Promise<void>;
    handleCancelDm(body: any, respond: RespondFn): Promise<void>;
  };
  zSettingsHandler: { register(app: App): void };
  zTopicRegistry: ZTopicRegistryLike;
  /** llmux (`auth`) card actions. Optional for older delegate providers. */
  registerAuthActions?(app: App): void;
}

export interface ActionHandlersProviders {
  createDelegates?: (ctx: ActionHandlerContext, stores: ActionHandlersStores) => ActionHandlerDelegates;
  isAdminUser?: (userId: string) => boolean;
}

const providers: Required<ActionHandlersProviders> = {
  createDelegates: () => {
    throw new Error('ActionHandlers delegate provider is not configured.');
  },
  isAdminUser: () => false,
};

export function setActionHandlersProviders(next: ActionHandlersProviders): void {
  if (next.createDelegates) providers.createDelegates = next.createDelegates;
  if (next.isAdminUser) providers.isAdminUser = next.isAdminUser;
}

const GOAL_UPDATE_MODAL_CALLBACK_ID = 'goal_update_modal_submit';
const AUTOSKILL_ADD_MODAL_CALLBACK_ID = 'autoskill_add_modal_submit';
const CRON_EDIT_MODAL_CALLBACK_ID = 'cron_edit_modal_submit';
const USER_SKILL_EDIT_MODAL_CALLBACK_ID = 'user_skill_edit_modal_submit';
const USER_SKILL_RENAME_MODAL_CALLBACK_ID = 'user_skill_rename_modal_submit';
const USER_SKILL_DELETE_MODAL_CALLBACK_ID = 'user_skill_delete_modal_submit';

/** Who answers a question from the dashboard. */
export interface DashboardAnswerOptions {
  /** Z 2026-11-27 — a signed-in admin in 관리자 모드. */
  adminMode?: boolean;
  /** #1584 — the user signed in to answer; without it a viewer token answered, and the answer runs as the owner. */
  signedIn?: boolean;
}

/** The options as a last argument, or none when nothing is set. */
const answerOptions = (opts: DashboardAnswerOptions = {}): [] | [DashboardAnswerOptions] => {
  const { adminMode, signedIn } = opts;
  return adminMode || signedIn ? [{ ...(adminMode ? { adminMode } : {}), ...(signedIn ? { signedIn } : {}) }] : [];
};

/**
 * Slack action/view registration surface. Concrete handlers are supplied by
 * the composition root so package code owns routing without importing app-only
 * services.
 */
export class ActionHandlers {
  private logger = new Logger('ActionHandlers');
  private formStore: PendingFormStore;
  private pendingInstructionConfirmStore: PendingInstructionConfirmStore;
  private turnFeedbackStore: TurnFeedbackStore;
  private delegates: ActionHandlerDelegates;

  constructor(private ctx: ActionHandlerContext) {
    this.formStore = new PendingFormStore();
    this.pendingInstructionConfirmStore = ctx.pendingInstructionConfirmStore ?? new PendingInstructionConfirmStore();
    this.turnFeedbackStore = new TurnFeedbackStore();
    this.turnFeedbackStore.load();
    this.delegates = providers.createDelegates(ctx, {
      formStore: this.formStore,
      pendingInstructionConfirmStore: this.pendingInstructionConfirmStore,
      turnFeedbackStore: this.turnFeedbackStore,
    });
  }

  getZTopicRegistry(): ZTopicRegistryLike {
    return this.delegates.zTopicRegistry;
  }

  registerHandlers(app: App): void {
    app.action('approve_tool', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.permissionHandler.handleApprove(body, respond as RespondFn);
    });

    app.action('deny_tool', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.permissionHandler.handleDeny(body, respond as RespondFn);
    });

    app.action('explain_tool', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.permissionHandler.handleExplain(body, respond as RespondFn);
    });

    app.action('approve_disable_rule_session', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.permissionHandler.handleApproveDisableRule(body, respond as RespondFn);
    });

    // SSOT 2026-11-02 T4 — the second question's button on a prompt the AI advised against.
    app.action('approve_tool_confirmed', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.permissionHandler.handleApproveConfirmed(body, respond as RespondFn);
    });

    app.action('terminate_session', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sessionHandler.handleTerminateSession(body, respond as RespondFn);
    });

    app.action('refresh_sessions', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sessionHandler.handleRefreshSessions(body, respond as RespondFn);
    });

    app.action('close_session_confirm', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sessionHandler.handleCloseConfirm(body, respond as RespondFn);
    });

    app.action('close_session_cancel', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sessionHandler.handleCloseCancel(body, respond as RespondFn);
    });

    app.action('compact_confirm', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.compactHandler.handleConfirm(body, respond as RespondFn);
    });

    app.action('compact_cancel', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.compactHandler.handleCancel(body, respond as RespondFn);
    });

    app.action('idle_close_session', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sessionHandler.handleIdleClose(body, respond as RespondFn);
    });

    app.action('idle_keep_session', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sessionHandler.handleIdleKeep(body, respond as RespondFn);
    });

    app.action(/^usage_card_tab:/, async ({ ack, body, client, respond }) => {
      await ack();
      await this.delegates.usageCardHandler.handleTabClick(body, client, respond as RespondFn);
    });

    app.action(/^user_choice_/, async ({ ack, body }) => {
      await ack();
      await this.delegates.choiceHandler.handleUserChoice(body);
    });

    app.action(/^autoskill_/, async ({ ack, body, respond, client }) => {
      await ack();
      await this.delegates.autoskillActionHandler.handleAction(body, respond as RespondFn, client);
    });

    // Cron management card: cron_<kind>:: — the `::` addressing suffix keeps
    // this disjoint from any future bare cron_* ids. `client` is needed by the
    // ✏️ edit button (views.open).
    app.action(/^cron_(model|target|mode|edit|run|delete)::/, async ({ ack, body, respond, client }) => {
      await ack();
      await this.delegates.cronActionHandler.handleAction(body, respond as RespondFn, client);
    });

    // Owner's answer to a cross-user `cron run` request (DM'd prompt, or the
    // in-thread fallback when the DM could not be delivered).
    app.action(/^cron_run_perm_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.cronRunPermissionHandler.handleAction(body, respond as RespondFn);
    });

    // #767 — the session owner's answer to someone else's instruction (DM'd prompt).
    app.action(/^instr_approval_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.instructionApprovalHandler?.handleAction(body, respond as RespondFn);
    });

    // SSOT 2026-11-12 — the sender's answer to "run this source-thread instruction as a new task?" (DM'd prompt).
    app.action(/^src_new_task_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.sourceThreadNewTaskHandler?.handleAction(body, respond as RespondFn);
    });

    app.view(CRON_EDIT_MODAL_CALLBACK_ID, async ({ ack, body }) => {
      await this.delegates.cronEditSubmitHandler.handleSubmit(ack as ViewAck, body);
    });

    app.view(AUTOSKILL_ADD_MODAL_CALLBACK_ID, async ({ ack, body, client }) => {
      await this.delegates.autoskillAddSubmitHandler.handleSubmit(ack as ViewAck, body, client);
    });

    app.action(/^user_skill_menu_/, async ({ ack, body, respond, client }) => {
      await ack();
      await this.delegates.userSkillMenuHandler.handleAction(body, respond as RespondFn, client);
    });

    app.action(/^user_skill_invoke_/, async ({ ack, body, respond, client }) => {
      await ack();
      await this.delegates.userSkillMenuHandler.handleAction(body, respond as RespondFn, client);
    });

    app.action(/^skill_perm_/, async ({ ack, body, respond, client }) => {
      await ack();
      await this.delegates.userSkillPermissionHandler.handleAction(body, respond as RespondFn, client);
    });

    // An admin's answer to an environment-skill permission request (DM'd prompt, or the in-thread
    // fallback when no DM could be delivered).
    app.action(/^env_skill_perm_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.envSkillPermissionHandler.handleAction(body, respond as RespondFn);
    });

    // An admin's answer to a secret-use card (secret-access WU2) — DM'd, or the in-thread fallback.
    app.action(/^secret_use_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.secretUseHandler?.handleAction(body, respond as RespondFn);
    });

    app.view(USER_SKILL_EDIT_MODAL_CALLBACK_ID, async ({ ack, body, client }) => {
      await this.delegates.userSkillEditSubmitHandler.handleSubmit(ack as ViewAck, body, client);
    });

    app.view(USER_SKILL_RENAME_MODAL_CALLBACK_ID, async ({ ack, body, client }) => {
      await this.delegates.userSkillRenameSubmitHandler.handleSubmit(ack as ViewAck, body, client);
    });

    app.view(USER_SKILL_DELETE_MODAL_CALLBACK_ID, async ({ ack, body, client }) => {
      await this.delegates.userSkillDeleteSubmitHandler.handleSubmit(ack as ViewAck, body, client);
    });

    app.action(/^multi_choice_/, async ({ ack, body }) => {
      await ack();
      await this.delegates.choiceHandler.handleMultiChoice(body);
    });

    app.action(/^edit_choice_/, async ({ ack, body }) => {
      await ack();
      await this.delegates.choiceHandler.handleEditChoice(body);
    });

    app.action(/^submit_form_/, async ({ ack, body }) => {
      await ack();
      await this.delegates.choiceHandler.handleFormSubmit(body);
    });

    app.action(/^reset_form_/, async ({ ack, body }) => {
      await ack();
      await this.delegates.choiceHandler.handleFormReset(body);
    });

    app.action(/^submit_all_recommended_/, async ({ ack, body }) => {
      await ack();
      await this.delegates.choiceHandler.handleSubmitAllRecommended(body);
    });

    app.action('custom_input_single', async ({ ack, body, client }) => {
      await ack();
      await this.delegates.formHandler.handleCustomInputSingle(body, client);
    });

    app.action(/^custom_input_multi_/, async ({ ack, body, client }) => {
      await ack();
      await this.delegates.formHandler.handleCustomInputMulti(body, client);
    });

    app.action(/^jira_transition_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.jiraHandler.handleTransition(body, respond as RespondFn);
    });

    app.action(/^merge_pr_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.prHandler.handleMerge(body, respond as RespondFn);
    });

    app.action(/^panel_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.actionPanelHandler.handleAction(body, respond as RespondFn);
    });

    app.action('accept_user', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.userAcceptanceHandler.handleAccept(body, respond as RespondFn);
    });

    app.action('deny_user', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.userAcceptanceHandler.handleDeny(body, respond as RespondFn);
    });

    app.action(/^mcp_tool_perm_approve_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.mcpToolPermissionHandler.handleApprove(body, respond as RespondFn);
    });

    app.action(/^mcp_tool_perm_deny_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.mcpToolPermissionHandler.handleDeny(body, respond as RespondFn);
    });

    // .prd/36 D1 — the #726 work queue busy card is gone; its buttons on a card from before answer "expired".
    app.action(/^(work_queue_wait|work_queue_cancel)$/, async ({ ack, respond }) => {
      await ack();
      await (respond as RespondFn)({
        replace_original: true,
        text: '⏱️ 만료된 요청입니다 — 필요하면 다시 요청해주세요.',
      });
    });

    app.action('channel_route_move', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.channelRouteHandler.handleMove(body, respond as RespondFn);
    });

    app.action('channel_route_stop', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.channelRouteHandler.handleStop(body, respond as RespondFn);
    });

    app.action('channel_route_stay', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.channelRouteHandler.handleStay(body, respond as RespondFn);
    });

    app.action(/^plugin_update_ignore_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.pluginUpdateHandler.handleIgnore(body, respond as RespondFn);
    });

    app.action(/^plugin_update_force_/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.pluginUpdateHandler.handleForceUpdate(body, respond as RespondFn);
    });

    app.action(/^instr_confirm_y:/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.instructionConfirmHandler.handleYes(body, respond as RespondFn);
    });

    app.action(/^instr_confirm_n:/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.instructionConfirmHandler.handleNo(body, respond as RespondFn);
    });

    app.action('managed_message_delete_cancel', async ({ ack, body, respond }) => {
      await ack();
      await this.handleManagedDeleteCancel(body, respond as RespondFn);
    });

    app.action('managed_message_delete_confirm', async ({ ack, body, respond }) => {
      await ack();
      await this.handleManagedDeleteConfirm(body, respond as RespondFn);
    });

    app.action('dm_delete_approve', async ({ ack, body, respond }) => {
      await ack();
      if (this.delegates.botDeleteHandler)
        await this.delegates.botDeleteHandler.handleApprove(body, respond as RespondFn);
      else await this.handleDmDeleteApprove(body, respond as RespondFn);
    });

    app.action('dm_delete_reject', async ({ ack, body, respond }) => {
      await ack();
      if (this.delegates.botDeleteHandler)
        await this.delegates.botDeleteHandler.handleReject(body, respond as RespondFn);
      else await this.handleDmDeleteReject(body, respond as RespondFn);
    });

    app.action('dm_delete_thread_confirm', async ({ ack, body, respond }) => {
      await ack();
      await this.handleDmDeleteThreadConfirm(body, respond as RespondFn);
    });

    app.action('dm_delete_thread_cancel', async ({ ack, body, respond }) => {
      await ack();
      await this.handleDmDeleteThreadCancel(body, respond as RespondFn);
    });

    // #1064 — turn-completion feedback (👍/👎). ACK first (3s budget), then
    // persist + acknowledge.
    app.action(TURN_FEEDBACK_ACTION_ID, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.feedbackHandler.handleFeedback(body, respond as RespondFn);
    });

    // #1064 — 🗑 dismiss the completion card. ACK first (3s budget), then delete.
    app.action(TURN_DISMISS_ACTION_ID, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.dismissHandler.handleDismiss(body, respond as RespondFn);
    });

    // A task the agent handed the human (user-action card): done / failed. ACK first, then resolve.
    app.action(/^user_action_(done|failed)$/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.userActionHandler?.handleResolve(body, respond as RespondFn);
    });

    // Safeguards halt — the admin unlock button (the only way to lift it).
    app.action(SAFEGUARD_ADMIN_RETRY_ACTION, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.safeguardHandler?.handleAdminRetry(body, respond as RespondFn);
    });

    app.view('custom_input_submit', async ({ ack, body, view }) => {
      await ack();
      await this.delegates.formHandler.handleCustomInputSubmit(body, view);
    });

    // ── Interactive goal list (S1) + cap-reached owner DM (S3) ──────────────
    app.action(/^goal_delete:/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.goalHandler.handleDelete(body, respond as RespondFn);
    });

    app.action(/^goal_pause:/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.goalHandler.handlePause(body, respond as RespondFn);
    });

    app.action(/^goal_resume:/, async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.goalHandler.handleResume(body, respond as RespondFn);
    });

    app.action(/^goal_update:/, async ({ ack, body, respond, client }) => {
      await ack();
      await this.delegates.goalHandler.handleUpdate(body, respond as RespondFn, client);
    });

    app.view(GOAL_UPDATE_MODAL_CALLBACK_ID, async ({ ack, body, client }) => {
      await this.delegates.goalHandler.handleUpdateSubmit(ack as ViewAck, body, client);
    });

    app.action('goal_continue_dm', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.goalHandler.handleContinueDm(body, respond as RespondFn);
    });

    app.action('goal_cancel_dm', async ({ ack, body, respond }) => {
      await ack();
      await this.delegates.goalHandler.handleCancelDm(body, respond as RespondFn);
    });

    this.delegates.zSettingsHandler.register(app);
    this.delegates.registerAuthActions?.(app);
  }

  /** `opts.adminMode` (Z 2026-11-27): a signed-in admin in 관리자 모드 answered; `opts.signedIn` (#1584) — passed on only when set. */
  async handleDashboardChoiceAnswer(
    sessionKey: string,
    choiceId: string,
    label: string,
    question: string,
    userId: string,
    opts?: DashboardAnswerOptions,
  ): Promise<void> {
    const handler = this.delegates.choiceHandler;
    return handler.handleChoiceFromDashboard(sessionKey, choiceId, label, question, userId, ...answerOptions(opts));
  }

  async handleDashboardMultiChoiceAnswer(
    sessionKey: string,
    selections: Record<string, { choiceId: string; label: string }>,
    userId: string,
    opts?: DashboardAnswerOptions,
  ): Promise<void> {
    const handler = this.delegates.choiceHandler;
    return handler.handleMultiChoiceFromDashboard(sessionKey, selections, userId, ...answerOptions(opts));
  }

  async handleDashboardSubmitRecommended(
    sessionKey: string,
    userId: string,
    opts?: DashboardAnswerOptions,
  ): Promise<void> {
    const handler = this.delegates.choiceHandler;
    return handler.handleSubmitRecommendedFromDashboard(sessionKey, userId, ...answerOptions(opts));
  }

  /** #1474 — a typed reply answered the session's question: its forms are answered too (see `takeAnsweredForms`). */
  takeAnsweredForms(sessionKey: string, questionFormIds?: readonly string[]): number {
    return this.delegates.choiceHandler.takeAnsweredForms?.(sessionKey, questionFormIds) ?? 0;
  }

  /** #1474 — was any of these forms of the session answered (taken by an answer)? */
  formsAnswered(sessionKey: string, formIds: readonly string[]): boolean {
    return this.delegates.choiceHandler.formsAnswered?.(sessionKey, formIds) === true;
  }

  getPendingForm(formId: string): PendingChoiceFormData | undefined {
    return this.formStore.get(formId);
  }

  setPendingForm(formId: string, data: PendingChoiceFormData): void {
    this.formStore.set(formId, data);
  }

  deletePendingForm(formId: string): void {
    this.formStore.delete(formId);
  }

  async invalidateOldForms(sessionKey: string, newFormId: string, slackApi: SlackApiForActions): Promise<void> {
    const oldForms = this.formStore.getFormsBySession(sessionKey);
    const expiredFormBlock = [{ type: 'section', text: { type: 'mrkdwn', text: '⏱️ _만료됨_' } }];

    for (const [formId, form] of oldForms) {
      if (formId === newFormId || !form.messageTs) continue;

      try {
        await slackApi.updateMessage(
          form.channel,
          form.messageTs,
          '⏱️ _이 폼은 새로운 폼으로 대체되었습니다._',
          expiredFormBlock,
        );
        this.logger.debug('Invalidated old form', { formId, sessionKey });
      } catch (error) {
        this.logger.warn('Failed to update expired form message', { formId, error });
      }

      this.formStore.delete(formId);
    }
  }

  loadPendingForms(): number {
    return this.formStore.loadForms();
  }

  savePendingForms(): void {
    this.formStore.saveForms();
  }

  private parseManagedDeleteValue(rawValue: string): {
    requesterId: string;
    targetChannel: string;
    targetTs: string;
  } | null {
    try {
      const value = JSON.parse(rawValue || '{}');
      if (
        typeof value.requesterId !== 'string' ||
        typeof value.targetChannel !== 'string' ||
        typeof value.targetTs !== 'string'
      ) {
        return null;
      }
      return value;
    } catch {
      return null;
    }
  }

  private async handleManagedDeleteCancel(body: any, respond: RespondFn): Promise<void> {
    const rawValue = body.actions?.[0]?.value || '{}';
    const value = this.parseManagedDeleteValue(rawValue);
    const actorId = body.user?.id;

    if (!value || !actorId) {
      this.logger.warn('Invalid managed delete cancel payload', { rawValue, actorId });
      return;
    }

    if (actorId !== value.requesterId) {
      await respond({
        text: '⚠️ 요청한 사용자만 이 버튼을 사용할 수 있습니다.',
        response_type: 'ephemeral',
        replace_original: false,
      });
      return;
    }

    await respond({
      text: '삭제를 취소했습니다.',
      replace_original: true,
    });
  }

  private async handleManagedDeleteConfirm(body: any, respond: RespondFn): Promise<void> {
    const rawValue = body.actions?.[0]?.value || '{}';
    const value = this.parseManagedDeleteValue(rawValue);
    const actorId = body.user?.id;

    if (!value || !actorId) {
      this.logger.warn('Invalid managed delete confirm payload', { rawValue, actorId });
      return;
    }

    if (actorId !== value.requesterId) {
      await respond({
        text: '⚠️ 요청한 사용자만 이 버튼을 사용할 수 있습니다.',
        response_type: 'ephemeral',
        replace_original: false,
      });
      return;
    }

    try {
      await this.ctx.slackApi.deleteMessage(value.targetChannel, value.targetTs);
      await respond({
        text: '🗑️ 메시지를 삭제했습니다.',
        replace_original: true,
      });
    } catch (error) {
      this.logger.warn('Failed to delete managed message', {
        targetChannel: value.targetChannel,
        targetTs: value.targetTs,
        error,
      });
      await respond({
        text: '⚠️ 메시지 삭제에 실패했습니다.',
        replace_original: true,
      });
    }
  }

  private async handleDmDeleteApprove(body: any, respond: RespondFn): Promise<void> {
    const rawValue = body.actions?.[0]?.value || '{}';
    const value = this.parseManagedDeleteValue(rawValue);
    const actorId = body.user?.id;

    if (!value || !actorId) {
      this.logger.warn('Invalid dm delete approve payload', { rawValue, actorId });
      return;
    }

    if (!providers.isAdminUser(actorId)) {
      await respond({
        text: '⚠️ 어드민만 삭제를 승인할 수 있습니다.',
        response_type: 'ephemeral',
        replace_original: false,
      });
      return;
    }

    try {
      await this.ctx.slackApi.deleteMessage(value.targetChannel, value.targetTs);
      await respond({
        text: `✅ <@${actorId}>님이 삭제를 승인했습니다. 메시지가 삭제되었습니다.`,
        replace_original: true,
      });

      try {
        const requesterDm = await this.ctx.slackApi.openDmChannel?.(value.requesterId);
        if (requesterDm) {
          await this.ctx.slackApi.postMessage?.(
            requesterDm,
            '✅ 어드민이 삭제 요청을 승인했습니다. 메시지가 삭제되었습니다.',
          );
        }
      } catch {
        // Best-effort notification only.
      }

      this.logger.info('Admin approved DM delete request', {
        adminId: actorId,
        requesterId: value.requesterId,
        targetChannel: value.targetChannel,
        targetTs: value.targetTs,
      });
    } catch (error) {
      this.logger.warn('Failed to delete message after admin approval', {
        targetChannel: value.targetChannel,
        targetTs: value.targetTs,
        error,
      });
      await respond({
        text: '⚠️ 메시지 삭제에 실패했습니다.',
        replace_original: true,
      });
    }
  }

  private async handleDmDeleteReject(body: any, respond: RespondFn): Promise<void> {
    const rawValue = body.actions?.[0]?.value || '{}';
    const value = this.parseManagedDeleteValue(rawValue);
    const actorId = body.user?.id;

    if (!value || !actorId) {
      this.logger.warn('Invalid dm delete reject payload', { rawValue, actorId });
      return;
    }

    if (!providers.isAdminUser(actorId)) {
      await respond({
        text: '⚠️ 어드민만 이 버튼을 사용할 수 있습니다.',
        response_type: 'ephemeral',
        replace_original: false,
      });
      return;
    }

    await respond({
      text: `❌ <@${actorId}>님이 삭제 요청을 거절했습니다.`,
      replace_original: true,
    });

    try {
      const requesterDm = await this.ctx.slackApi.openDmChannel?.(value.requesterId);
      if (requesterDm) {
        await this.ctx.slackApi.postMessage?.(requesterDm, '❌ 어드민이 삭제 요청을 거절했습니다.');
      }
    } catch {
      // Best-effort notification only.
    }

    this.logger.info('Admin rejected DM delete request', {
      adminId: actorId,
      requesterId: value.requesterId,
      targetChannel: value.targetChannel,
      targetTs: value.targetTs,
    });
  }

  private parseDmDeleteThreadValue(rawValue: string): {
    requesterId: string;
    targetChannel: string;
    threadTs: string;
    linkChannel: string;
    linkTs: string;
  } | null {
    try {
      const value = JSON.parse(rawValue || '{}');
      if (
        typeof value.requesterId !== 'string' ||
        typeof value.targetChannel !== 'string' ||
        typeof value.threadTs !== 'string' ||
        typeof value.linkChannel !== 'string' ||
        typeof value.linkTs !== 'string'
      ) {
        return null;
      }
      return value;
    } catch {
      return null;
    }
  }

  /**
   * End the session anchored to a thread whose root is about to be (or has just
   * been) deleted.
   *
   * Keyed on channel AND thread together: a thread ts is only unique within its
   * channel, so terminating on the ts alone could reach into another channel's
   * session. Best-effort by design — no session for this thread is the normal
   * case, and a failure here must never abort the deletion the admin asked for.
   */
  private terminateSessionForThread(channel: string, threadTs: string): void {
    try {
      const claudeHandler = this.ctx.claudeHandler;
      const sessionKey = claudeHandler?.getSessionKey?.(channel, threadTs);
      if (!sessionKey) {
        return;
      }
      if (claudeHandler?.terminateSession?.(sessionKey)) {
        this.logger.info('Terminated session bound to a deleted thread root', { channel, threadTs, sessionKey });
      }
    } catch (error) {
      this.logger.warn('Failed to terminate session for deleted thread root', { channel, threadTs, error });
    }
  }

  private async handleDmDeleteThreadConfirm(body: any, respond: RespondFn): Promise<void> {
    const rawValue = body.actions?.[0]?.value || '{}';
    const value = this.parseDmDeleteThreadValue(rawValue);
    const actorId = body.user?.id;

    if (!value || !actorId) {
      this.logger.warn('Invalid dm delete thread confirm payload', { rawValue, actorId });
      return;
    }

    // Only the admin who requested the deletion may confirm a full-thread wipe.
    if (!providers.isAdminUser(actorId) || actorId !== value.requesterId) {
      await respond({
        text: '⚠️ 요청한 어드민만 스레드 전체 삭제를 확정할 수 있습니다.',
        response_type: 'ephemeral',
        replace_original: false,
      });
      return;
    }

    try {
      // Replace the confirm prompt right away so the admin sees it's in progress.
      // (response_url has a 5-call/30min limit, so live progress is rendered via
      // chat.update on a separately posted status message instead.)
      await respond({
        text: '⏳ 스레드 전체 삭제를 시작합니다…',
        replace_original: true,
      });

      // Post a status message we can update every ~10s with live progress.
      let statusTs: string | undefined;
      try {
        const posted = await this.ctx.slackApi.postMessage?.(
          value.linkChannel,
          '⏳ 작업중… 삭제 대상을 집계하고 있습니다.',
        );
        statusTs = posted?.ts;
      } catch (error) {
        this.logger.debug('Failed to post delete-progress status message', { error });
      }

      const PROGRESS_INTERVAL_MS = 10_000;
      let lastUpdate = 0;
      const renderProgress = async (deleted: number, total: number, done: boolean): Promise<void> => {
        if (!statusTs) {
          return;
        }
        const pct = total > 0 ? Math.floor((deleted / total) * 100) : 100;
        const text = done
          ? `✅ 완료: 전체 ${total}개 중 ${deleted}개를 삭제했습니다.`
          : `⏳ 작업중… 전체 ${total}개 중 ${deleted}개 삭제 (${pct}%)`;
        try {
          await this.ctx.slackApi.updateMessage?.(value.linkChannel, statusTs, text);
        } catch (error) {
          this.logger.debug('Failed to update delete-progress status message', { error });
        }
      };

      // Delete bot-authored replies first (with throttled progress), then the root.
      const result = await this.ctx.slackApi.deleteThreadBotMessages?.(value.targetChannel, value.threadTs, {
        onProgress: async ({ deleted, total }) => {
          const now = Date.now();
          // Always render the very first event (shows the total up front) and then
          // throttle subsequent updates to at most once per 10s.
          if (lastUpdate !== 0 && now - lastUpdate < PROGRESS_INTERVAL_MS) {
            return;
          }
          lastUpdate = now;
          await renderProgress(deleted, total, false);
        },
      });

      await this.ctx.slackApi.deleteMessage(value.targetChannel, value.threadTs);

      // The thread is gone; now the session that was anchored to it must go too.
      //
      // A session holds its thread by ts. Once the root is deleted that anchor
      // dangles, and Slack does not reject a post against a dead thread_ts — it
      // quietly drops the threading and publishes to the whole channel. A session
      // left alive keeps its sweeper timers, so its expiry/sleep notices resurface
      // as top-level channel messages hours later.
      //
      // Ordering is the point: terminateSession is irreversible (it archives,
      // cleans up working directories and drops the registry entry), while every
      // delete above can fail. Running it first would let a failed delete leave
      // the session destroyed and the thread still standing — the user loses the
      // session AND keeps the mess. Running it here means the two states only ever
      // move together. Same rule as the single-message delete path.
      //
      // If this itself fails it is logged and swallowed, and the session is left
      // dangling — which is precisely the case the post-time thread-root gate in
      // SessionUiManager exists to absorb. Two layers, so neither has to be
      // perfect.
      this.terminateSessionForThread(value.targetChannel, value.threadTs);

      await this.ctx.slackApi.addReaction?.(value.linkChannel, value.linkTs, 'white_check_mark');

      const total = result?.total ?? 0;
      const deleted = result?.deleted ?? 0;
      await renderProgress(deleted, total, true);

      this.logger.info('Admin confirmed full thread delete', {
        adminId: actorId,
        targetChannel: value.targetChannel,
        threadTs: value.threadTs,
        total,
        deleted,
      });
    } catch (error) {
      this.logger.warn('Failed to delete thread after admin confirm', {
        targetChannel: value.targetChannel,
        threadTs: value.threadTs,
        error,
      });
      await this.ctx.slackApi.addReaction?.(value.linkChannel, value.linkTs, 'x');
      await respond({
        text: '⚠️ 스레드 삭제에 실패했습니다.',
        replace_original: true,
      });
    }
  }

  private async handleDmDeleteThreadCancel(body: any, respond: RespondFn): Promise<void> {
    const rawValue = body.actions?.[0]?.value || '{}';
    const value = this.parseDmDeleteThreadValue(rawValue);
    const actorId = body.user?.id;

    if (!value || !actorId) {
      this.logger.warn('Invalid dm delete thread cancel payload', { rawValue, actorId });
      return;
    }

    if (actorId !== value.requesterId) {
      await respond({
        text: '⚠️ 요청한 어드민만 이 버튼을 사용할 수 있습니다.',
        response_type: 'ephemeral',
        replace_original: false,
      });
      return;
    }

    await respond({
      text: '스레드 삭제를 취소했습니다.',
      replace_original: true,
    });
  }
}
