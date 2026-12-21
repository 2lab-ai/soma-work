import { capAskOf } from '@soma/slack/goal/read';
import { installConsoleRedaction } from './logger';

installConsoleRedaction();

import './env-paths';
import {
  registerHierarchicalMemoryStore,
  registerMemoryStore,
  registerSkillStore,
} from 'somalib/model-commands/catalog';
import { hierarchicalMemoryStore, setHierarchicalMemoryPromptInvalidationHook } from './hierarchical-memory';
import { consolidateUserMemory } from './memory-auto-capture';
import * as userMemoryStore from './user-memory-store';
import { setSettingsPromptInvalidationHook, userSettingsStore } from './user-settings-store';
import { gatedManageSkillCopy } from './user-skill-copy-gate';
import {
  createUserSkill,
  deleteUserSkill,
  listUserSkills,
  renameUserSkill,
  setSkillPromptInvalidationHook,
  shareUserSkill,
  updateUserSkill,
} from './user-skill-store';

registerMemoryStore(userMemoryStore);
registerHierarchicalMemoryStore(hierarchicalMemoryStore);
registerSkillStore({
  listSkills: listUserSkills,
  createSkill: createUserSkill,
  updateSkill: updateUserSkill,
  deleteSkill: deleteUserSkill,
  shareSkill: shareUserSkill,
  renameSkill: renameUserSkill,
  // Copy is permission-gated (S1/S6/S8 + owner permission): A may only copy B's
  // skill when B granted access — see `gatedManageSkillCopy`.
  copySkill: (user, sourceUser, name, newName) => gatedManageSkillCopy(user, sourceUser, name, newName),
});

// #771 — the English display catalogs (dashboard pages, Slack text): loading registers them.
import '@soma/common/i18n-en';
import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import { createCwdReader } from '@soma/common/process-sampler/cwd-reader';
import { runReadOnly } from '@soma/common/process-sampler/read-only';
import type { AgentTreeEvent } from '@soma/slack/agent-tree';
import type { LiveUsageCall } from '@soma/slack/live-usage';
import * as path from 'path';
import { CronStorage } from 'somalib/cron/cron-storage';
import { readLaneThreadsFromConfigFile, readPinnedQueuesFromConfigFile } from 'somalib/work-queue/config';
import { WORK_QUEUE_FILE, WorkQueueStore, workQueueStoreAvailable } from 'somalib/work-queue/store';
import {
  initA2tService,
  initDictationA2tService,
  shutdownA2tService,
  shutdownDictationA2tService,
} from './a2t/a2t-service';
import { isAdminUser } from './admin-utils';
import { auxModelFor } from './agent-runtime/aux-model';
import { getClaudeChildProcessRegistry } from './agent-runtime/claude-child-process-registry';
import { initAuthRuntimeDefault } from './auth/auth-runtime';
import { isLlmuxUp } from './auth/llmux-client';
import { setQueryEnvAdditional } from './auth/query-env-builder';
import { getAllChannels, getChannel, scanChannels } from './channel-registry';
import { ClaudeHandler } from './claude-handler';
import { emitCodeMetrics, sessionMergeSink } from './code-changes/metrics';
import { createCodeChangesService, type NodeCardCollect } from './code-changes/service';
import { getCodeChangesStore } from './code-changes/store';
import {
  config,
  getIncidentTrustedSource,
  getLinkLeakReportConfig,
  getReportTimezone,
  runPreflightChecks,
  validateConfig,
} from './config';
import { loadDotenvForConfig } from './config-env-substitution';
import { loadConfig } from './config-loader';
import {
  broadcastArtifactUpdate,
  broadcastConversationUpdate,
  broadcastPhoneCallUpdate,
  broadcastSessionUpdate,
  broadcastSummaryTitleChanged,
  broadcastTaskUpdate,
  broadcastWorkLog,
  getConversation,
  getDashboardSessionUrl,
  getViewerBaseUrl,
  initRecorder,
  matchSlackUsersByEmail,
  recordExecutiveSummaryTurn,
  scheduleLiveSessionUpdate,
  setDashboardBotName,
  setDashboardChoiceAnswerHandler,
  setDashboardCloseHandler,
  setDashboardCommandClassifier,
  setDashboardCommandHandler,
  setDashboardCronSource,
  setDashboardEffortHandler,
  setDashboardEpicTasks,
  setDashboardFollowupHandler,
  setDashboardGoalDecisionHandler,
  setDashboardGoalHandler,
  setDashboardGoalRuntime,
  setDashboardInstructionApprovals,
  setDashboardLifecycleHandler,
  setDashboardModelHandler,
  setDashboardMultiChoiceAnswerHandler,
  setDashboardNewTaskProvider,
  setDashboardNodeProcessSource,
  setDashboardNodeReconnecting,
  setDashboardPermissionAnswerHandler,
  setDashboardProcessSource,
  setDashboardRollbackHandler,
  setDashboardSessionAccessor,
  setDashboardStopHandler,
  setDashboardSubmitRecommendedHandler,
  setDashboardTaskAccessor,
  setDashboardTaskPlanHandler,
  setDashboardTrashHandler,
  setDashboardUserActionHandler,
  setDictationConfig,
  setOAuthDirectoryLookup,
  setOAuthUserLookup,
  setOnSummaryGeneratedCallback,
  setOnTurnRecordedCallback,
  setSessionTitleBridge,
  startWebServer,
  stopWebServer,
} from './conversation';
import { nodeCardSnapshotSource, setArtifactSnapshotSource } from './conversation/artifact-capture';
import { getArtifactStore } from './conversation/artifacts';
import {
  conversationCardFinder,
  setCodeChangesNodeFiles,
  setCodeChangesNodeSupport,
  setCodeChangesRefresher,
  setCodeChangesSessionOf,
} from './conversation/code-changes-routes';
import { setInstructionProgressListener } from './conversation/instruction-progress';
import { setMailboxRoutesSessionOwner } from './conversation/mailbox-routes';
import type { NewTaskAttachment } from './conversation/new-task';
import { createNewTaskProvider, createSlackSteerUploader } from './conversation/new-task-provider';
import { setNodeProcessSource } from './conversation/node-process-routes';
import { setProjectRepoSource } from './conversation/project-memory-routes';
import { effectiveViewerUrl } from './conversation/public-url';
import { createSessionWorkLogAppender } from './conversation/session-work-log';
import { setSettingsRegistry } from './conversation/settings-routes';
import { setSkillsEnvRegistrySource } from './conversation/skills-routes';
import { createSlackDirectoryLookup } from './conversation/slack-directory-lookup';
import { isPrivateTask } from './conversation/task-visibility';
import { flushWorkLog, readWorkLog, setOnWorkLogAppendedCallback, type WorkLogInput } from './conversation/work-log';
import { setWorkerNodeSource } from './conversation/workers-routes';
import { CronScheduler, type SyntheticMessageEvent, setActiveCronScheduler } from './cron-scheduler';
import { injectedRouteContext } from './dashboard-inject-route';
import { forceMigrateOpus1m } from './deploy/force-migrate-opus-1m';
import { GPT_5_6_UPSTREAM_SLUG, syncLlmuxCodexModel } from './deploy/llmux-codex-model-sync';
import { migrateAllUsersMinimalOnce } from './deploy/migrate-all-users-minimal-once';
import { migrateAllUsersOpusOnce } from './deploy/migrate-all-users-opus-once';
import { migrateAtlassianMcpV2 } from './deploy/migrate-atlassian-mcp-v2';
import { migrateCronOpusOnce } from './deploy/migrate-cron-opus-once';
import { migrateDefaultGptToOpusOnce } from './deploy/migrate-default-gpt-to-opus-once';
import { migrateThreadHeaderDashboardLinkOnce } from './deploy/migrate-threadheader-dashboard-link-once';
import { rotateLlmuxTenantKeysOnce } from './deploy/rotate-llmux-tenant-keys-once';
import { initializeDispatchService } from './dispatch-service';
import { CONFIG_FILE, DATA_DIR, PLUGINS_DIR } from './env-paths';
import { envSkillRegistry } from './env-skill-registry';
import { discoverInstallations, getGitHubAppAuth, isGitHubAppConfigured } from './github-auth.js';
import { createGithubReceiptChecker } from './github-receipt';
import { noteHostBoot, settleHostBootRecovery } from './host-boot';
import { InstructionApprovals, setInstructionApprovals } from './instruction-approval';
import {
  fetchGitHubCheckRuns,
  fetchGitHubPullActivity,
  fetchGitHubPullState,
  fetchGitHubPullsForHead,
  fetchGitHubReceiptObject,
} from './link-metadata-fetcher';
import { Logger } from './logger';
import { parseMailboxConfig } from './mailbox/config';
import { createMailboxPoller } from './mailbox/host';
import type { MailboxPoller } from './mailbox/poller';
import { McpManager } from './mcp-manager';
import { startLinkLeakReport, startReportScheduler, stopLinkLeakReport, stopReportScheduler } from './metrics';
import { getMetricsEmitter } from './metrics/event-emitter';
import { MetricsEventStore } from './metrics/event-store';
import { creatorDays, creatorsOf, fetchBotItems } from './metrics/link-leak-report';
import { calculateTokenCost, hasModelPricing } from './metrics/model-registry';
import { ReportPublisher } from './metrics/report-publisher';
import { clampEffortToModel } from './model-catalog';
import { bootModelCatalog } from './model-catalog-boot';
import {
  evaluateAndMaybeRotate,
  notifyAutoRotation,
  type OAuthRefreshScheduler,
  startOAuthRefreshScheduler,
  startUsageRefreshScheduler,
  type UsageRefreshScheduler,
} from './oauth';
import { answerPermissionPrompt } from './permission-prompt-response';
import { startPhoneService } from './phone';
import { summarizeCall } from './phone/call-store';
import type { PhoneService } from './phone/phone-service';
import { getPhoneCallStore } from './phone/store-instance';
import { acquirePidLock, releasePidLock } from './pid-lock';
import { BUNDLED_PLUGINS } from './plugin/bundled';
import { PluginManager } from './plugin/plugin-manager';
import { startProcessMonitor } from './process-monitor';
import { setActiveCpuLimits, taskCpuCap, UserCpuLimits } from './process-monitor/cpu-limits';
import { findTaskOfFolder, LeftoverKeeper } from './process-monitor/leftover-keeper';
import { LEFTOVERS_FILE, LeftoverBook } from './process-monitor/leftovers';
import { taskBaseDirs } from './process-monitor/stray-scan';
import { setActiveWorkerNicknames, WorkerNicknames } from './process-monitor/worker-nicknames';
import { getProjectMemoryStore, normalizeProjectSlug } from './project-memory-store';
import { getVersionInfo, notifyRelease } from './release-notifier';
import {
  nodeOwnerNoticeText,
  nodeTurnLinkText,
  setNodeOwnerNotifier,
  setNodeTurnLinkListener,
} from './remote-node-dispatch';
import { sweepNodeGitTokensAtStart } from './remote-node-git-sweep';
import {
  createNodeRunPlanner,
  type PlacementRepoSource,
  setPlacementRepoSource,
  setUserNodeDirectory,
  userNodeDirectory,
} from './remote-node-placement';
import {
  type NodeCardMirror,
  provenView,
  setNodeCardMirror,
  sweepStaleNodeForkStages,
  transcriptSourceOfAsync,
  unavailableNodeCardMirror,
} from './remote-node-transcripts';
import {
  getRemoteNodesConfig,
  isNodeDispatchOn,
  isNodeRegistrationOn,
  parseRemoteNodesConfig,
  setRemoteNodesConfig,
} from './remote-nodes-config';
import { clearDaemonReady, clearStaleDaemonReady, publishDaemonReadiness } from './service-readiness';
import { applyAgentEvent } from './session/agent-registry';
import {
  type AgentSpendReader,
  type AgentSpendReaderOptions,
  backfillAgentSpend,
  createAgentSpendReader,
} from './session/agent-spend';
import { resolveEffectiveAutoCompact } from './session/autocompact-policy';
import { allowedEffortsFor } from './session/effort-menu';
import { switchSessionEffort } from './session/effort-switch';
import { productionModelCatalogDeps } from './session/model-catalog-deps';
import { switchSessionModel } from './session/model-switch';
import { applyTodoList, creditTaskUsage, emptyTaskLedger, ledgerTasks } from './session/task-ledger';
import {
  createMainCallReader,
  type MainCallReader,
  reconcileTaskCalls,
  type TranscriptCall,
} from './session/task-usage-reconcile';
import { getArchiveStore, restoreArchivedCard } from './session-archive';
import {
  checkedOutElsewhereWith,
  createSessionPrReconciler,
  findGitCheckouts,
  gitContainsCommit,
  type NodeCheckouts,
  scanGitCheckouts,
} from './session-pr-reconciler';
import {
  createFilePrWatchStore,
  createSessionPrWatch,
  createSettledDelivery,
  type SessionPrWatch,
} from './session-pr-watch';
import { applySummaryTitle } from './session-title-policy';
import { runBootRecovery, settleRebootUnlessHeld } from './slack/boot-recovery';
import { SkillForceHandler } from './slack/commands/skill-force-handler';
import {
  displayLangMiddleware,
  installRespondTranslation,
  installSlackDisplayTranslation,
} from './slack/display-translate';
import { envHandoffRuns } from './slack/env-handoff-runs';
import {
  captureSessionIdentity,
  createEnvSkillHandoffHost,
  envSkillWakeState,
  inertSkillRefs,
} from './slack/env-skill-handoff-host';
import {
  answerGoalCapDecision,
  flushGoalCapDmSync,
  retireGoalCapDecision,
  setGoalCapDecisionSurfaces,
} from './slack/goal-cap-decision';
import { GoalLoopController } from './slack/goal-loop-controller';
import { setGoalLoopResumeHandler, setHostGoalActionHandler } from './slack/goal-loop-resume';
import { type StreamExecutorProviders, setStreamExecutorProviders } from './slack/pipeline/stream-executor';
import {
  enqueueOrActivateGoal,
  restoreGoalState,
  setGoalCapDecisionRetirer,
  snapshotGoalState,
} from './slack/session-goal';
import { composeExecutiveSummaryMarkdown, parseExecutiveSummary } from './slack/summary-service';
import { setUiSurfacesConfig } from './slack/surface-config';
import { threadCardProviders } from './slack/thread-card-data';
import { setThreadHeaderProviders } from './slack/thread-header-builder';
import {
  type AnswerUserActionCode,
  answerUserAction,
  getUserActionNotifier,
  notifierFromInjection,
  setUserActionNotifier,
} from './slack/user-action-host';
import { SlackHandler } from './slack-handler';
import { signingSecretOption } from './slack-signing-secret';
import { type SocketWatchdogUnhealthyReason, startSlackSocketWatchdog } from './slack-socket-watchdog';
import { notifyStartup } from './startup-notifier';
import { ensureChildFolder } from './task-turn/epic-child-folder';
import { archivedCostUsd, epicTreeCostUsd } from './task-turn/epic-cost';
import { setEpicHost } from './task-turn/epic-server';
import { chainEndOf, createSlackEpicHost, createSlackEpicWaker } from './task-turn/epic-slack';
import { createEpicTreeGate } from './task-turn/epic-tree-gate';
import { setPlanHost } from './task-turn/plan-server';
import { createDashboardCloseHandler } from './task-turn/task-close';
import { planGoalObjective } from './task-turn/task-goal';
import type { TaskPlanDoc } from './task-turn/task-plan';
import { createSlackPlanDecider } from './task-turn/task-plan-decision';
import { createDashboardStopHandler } from './task-turn/task-stop';
import { startTokenBurnMonitor, stopTokenBurnMonitor } from './token-burn/boot';
import { getTokenManager } from './token-manager';
import { buildThreadPermalink } from './turn-notifier';
import type { ConversationSession } from './types';
import { productionSettingsRegistry } from './user-settings-registry-production';
import { getActiveUserTaskQueue, setActiveUserTaskQueue } from './user-task-queue/active';
import { createUserTaskQueueHost } from './user-task-queue/host';
import { prWatchDeliveryPorts } from './user-task-queue/pr-watch-ports';
import { registerUserTaskQueueActions } from './user-task-queue/slack-surface';
import { holderErrorOf, setActiveWorkQueueHost, WorkQueueHost } from './work-queue/host';
import { waitsOnHost } from './work-queue/host-wait';
import {
  LANE_THREADS_FILE,
  LaneThreads,
  laneThreadFileStore,
  laneThreadPostClient,
  slackFindOwn,
  slackLanePost,
} from './work-queue/lane-threads';

const logger = new Logger('Main');

/** #853 — the thread note when a Slack session's plan waits for its owner. */
const PLAN_WAITING_NOTE =
  '📋 작업 계획이 올라왔어요 — 대시보드에서 확인하고 시작·취소하거나, 고칠 점을 이 스레드에 보내세요';
const PLAN_WAITING_LINK = '카드 열기';

/** The phone lines (.prd/30-phone-calls-spec.md) — set at boot when an environment has one; stopped on shutdown. */
let phoneService: PhoneService | null = null;

async function start() {
  const startTime = Date.now();
  const timing = (label: string) => {
    const elapsed = Date.now() - startTime;
    logger.info(`[${elapsed}ms] ${label}`);
  };

  try {
    // Validate configuration
    validateConfig();
    timing('Config validated');

    // Single instance guard — prevent duplicate processes (Issue #152)
    if (!acquirePidLock(DATA_DIR)) {
      logger.error(
        'Another soma-work instance is already running. Exiting to prevent duplicate Socket Mode connections.',
      );
      process.exit(1);
    }
    timing('PID lock acquired');
    // 2026-12-01 — read the host boot time the previous process recorded, then record this one (under the lock, so
    // no second start overwrites it first). An unclean end across a host boot holds the sessions for a person.
    const hostRebooted = noteHostBoot(DATA_DIR);
    if (hostRebooted) logger.warn('The host booted since the previous bot process started');

    // Only now. A readiness marker that outlived its daemon would have the
    // service manager read a previous run's "I am connected" and call this boot
    // green before it has done anything — but clearing it BEFORE the lock would
    // be worse: a second startup that is about to lose the lock race would
    // erase the RUNNING daemon's valid marker on its way out. Holding the lock
    // is what makes a non-matching marker provably stale.
    clearStaleDaemonReady(DATA_DIR);

    // #1003 — release the PID lock on EVERY exit path, not just SIGINT/SIGTERM.
    // The socket-watchdog trip (`process.exit(1)`), the preflight-failure exit,
    // and the uncaughtException/unhandledRejection crash handlers all bypass
    // `cleanup`, so without this the lock file survives and the next boot logs
    // "Stale PID lock detected" (~45x/rotation in dev ≈ 2× each watchdog
    // restart). Registered immediately after acquisition so it also covers an
    // exit between here and the SIGINT/SIGTERM wiring below. Must stay
    // synchronous — `releasePidLock` uses sync fs only, and only unlinks when
    // the lock file still holds THIS pid (safe no-op otherwise).
    process.on('exit', () => {
      getClaudeChildProcessRegistry().killAllSync('SIGKILL');
      // Same reasoning as the lock, and the same exit-path coverage: readiness
      // is a claim about a LIVE socket, so it must not survive the process that
      // made it. Synchronous and self-silencing, like `releasePidLock`.
      clearDaemonReady(DATA_DIR);
      releasePidLock(DATA_DIR);
    });

    // Initialize token manager (before preflight — tokens may be needed for API calls)
    // Align DATA_DIR so getTokenManager()'s singleton resolves the same cct-store.json
    // path as env-paths computed above (branch detection + dotenv already ran).
    process.env.DATA_DIR = DATA_DIR;
    const tokenManager = getTokenManager();
    await tokenManager.init({ startReaper: true });
    timing('TokenManager initialized');

    // One-shot OPUS-FAMILY migration: user defaults on any `claude-opus-*`
    // generation (bare or `[1m]`) are rewritten to `claude-opus-5-5[1m]`. Every
    // other user is left untouched — the all-user rewrite this used to
    // perform was retired on 2026-08-26. Gated by a TARGET-AWARE marker in
    // DATA_DIR, so a host carrying the retired `gpt-5.6-sol` marker re-runs
    // exactly once for the new target and then skips.
    const opusDefaultMigration = forceMigrateOpus1m({ dataDir: DATA_DIR });
    logger.info(
      `opus default-model migration: ${opusDefaultMigration.status} (migrated=${opusDefaultMigration.migrated}/${opusDefaultMigration.total}, marker=${opusDefaultMigration.markerFile})`,
    );
    // The settings singleton loaded during MODULE IMPORT (see the static
    // import above), i.e. before this migration ran, so it is holding the
    // pre-migration defaults. Re-read the file the migration just wrote —
    // otherwise this very process serves stale defaults until the next boot.
    // Only when something was actually written: a `skipped` (or applied-but-
    // zero) run leaves the file untouched, so a reload would be pure I/O.
    if (opusDefaultMigration.status === 'applied' && opusDefaultMigration.migrated > 0) {
      userSettingsStore.reloadSettings();
      logger.info(`reloaded user settings after opus migration (migrated=${opusDefaultMigration.migrated})`);
    }
    timing('opus default-model migration evaluated');

    // 2026-09-28 one-time ALL-USER rewrite: every user's default → the latest
    // opus (`MODEL_ALIASES.opus`). Unlike the opus-family migration above,
    // the marker is PRESENCE-only and written BEFORE the data, so this never
    // runs twice on a host and a user who switches back afterwards keeps their
    // choice. A throw before the marker (unreadable / mis-shaped file) wrote
    // nothing and is retried next boot; a throw after it is a missed one-shot
    // (logged below), never a replay. Either way it must not stop the boot.
    // The singleton loaded at import time may be stale whenever the migration
    // got past the marker check, so reload unless it was a clean skip —
    // including after a throw.
    let allUsersOpusStatus: 'skipped' | 'applied' | 'failed' = 'failed';
    try {
      const allUsersOpus = migrateAllUsersOpusOnce({ dataDir: DATA_DIR });
      allUsersOpusStatus = allUsersOpus.status;
      logger.info(
        `all-users opus one-time migration: ${allUsersOpus.status} (target=${allUsersOpus.target}, migrated=${allUsersOpus.migrated}/${allUsersOpus.total}, marker=${allUsersOpus.markerFile})`,
      );
    } catch (error) {
      logger.error('all-users opus one-time migration FAILED — check the marker before assuming a retry', error);
    } finally {
      if (allUsersOpusStatus !== 'skipped') {
        try {
          userSettingsStore.reloadSettings();
          logger.info(`reloaded user settings after all-users opus migration (status=${allUsersOpusStatus})`);
        } catch (error) {
          logger.error('reloadSettings after all-users opus migration failed', error);
        }
      }
    }
    timing('all-users opus migration evaluated');

    // 2026-11-19 one-time rewrite of users on the OLD default: a saved default
    // of `gpt-5.6-sol` (the default until today) or the retired `gpt-5.5` →
    // the latest opus (`MODEL_ALIASES.opus`, the new DEFAULT_MODEL). Every
    // other saved choice is kept; sessions.json is not touched. Same
    // presence-only, marker-first contract as the all-users opus rewrite
    // above, so a user who switches back keeps that choice. Own try/catch;
    // never blocks boot, and the settings singleton is reloaded unless it was
    // a clean skip (including after a throw).
    let defaultGptToOpusStatus: 'skipped' | 'applied' | 'failed' = 'failed';
    try {
      const defaultGptToOpus = migrateDefaultGptToOpusOnce({ dataDir: DATA_DIR });
      defaultGptToOpusStatus = defaultGptToOpus.status;
      logger.info(
        `default gpt→opus one-time migration: ${defaultGptToOpus.status} (target=${defaultGptToOpus.target}, migrated=${defaultGptToOpus.migrated}/${defaultGptToOpus.total}, marker=${defaultGptToOpus.markerFile})`,
      );
    } catch (error) {
      logger.error('default gpt→opus one-time migration FAILED — check the marker before assuming a retry', error);
    } finally {
      if (defaultGptToOpusStatus !== 'skipped') {
        try {
          userSettingsStore.reloadSettings();
          logger.info(`reloaded user settings after default gpt→opus migration (status=${defaultGptToOpusStatus})`);
        } catch (error) {
          logger.error('reloadSettings after default gpt→opus migration failed', error);
        }
      }
    }
    timing('default gpt→opus migration evaluated');

    // 2026-10-16 one-time ALL-USER Slack verbosity rewrite (spec 10 §3.2-1):
    // every user default → `minimal` and every persisted session mask in
    // sessions.json → LOG_MINIMAL. Same presence-only, marker-first contract
    // as the opus rewrite above. Runs BEFORE `slackHandler.loadSavedSessions()`
    // further down, so the restored sessions read the rewritten masks. No
    // second writer can race it: the O_EXCL pid lock `acquirePidLock(DATA_DIR)`
    // (src/pid-lock.ts) is held from the top of start() above. Own try/catch;
    // never blocks boot, and the settings singleton is reloaded unless it was
    // a clean skip (including after a throw).
    let allUsersMinimalStatus: 'skipped' | 'applied' | 'failed' = 'failed';
    try {
      const allUsersMinimal = migrateAllUsersMinimalOnce({ dataDir: DATA_DIR });
      allUsersMinimalStatus = allUsersMinimal.status;
      logger.info(
        `all-users log-minimal one-time migration: ${allUsersMinimal.status} (migrated users ${allUsersMinimal.users.migrated}/${allUsersMinimal.users.total}, sessions ${allUsersMinimal.sessions.migrated}/${allUsersMinimal.sessions.total}, marker=${allUsersMinimal.markerFile})`,
      );
    } catch (error) {
      logger.error('all-users log-minimal one-time migration FAILED — check the marker before assuming a retry', error);
    } finally {
      if (allUsersMinimalStatus !== 'skipped') {
        try {
          userSettingsStore.reloadSettings();
          logger.info(`reloaded user settings after all-users log-minimal migration (status=${allUsersMinimalStatus})`);
        } catch (error) {
          logger.error('reloadSettings after all-users log-minimal migration failed', error);
        }
      }
    }
    timing('all-users log-minimal migration evaluated');

    // 2026-09-28 one-time cron rewrite: every job's model → `{type:'opus'}`
    // (resolved to the latest opus at fire time). Same presence-only,
    // marker-first contract as above. Runs here — BEFORE `app.start()` — so no
    // Slack event can have spawned a session whose cron MCP subprocess writes
    // cron-jobs.json concurrently. Own try/catch: a failure never blocks boot.
    try {
      const cronOpus = migrateCronOpusOnce({ cronFile: path.join(DATA_DIR, 'cron-jobs.json'), dataDir: DATA_DIR });
      logger.info(
        `cron opus one-time migration: ${cronOpus.status} (migrated=${cronOpus.migrated}/${cronOpus.total}, marker=${cronOpus.markerFile})`,
      );
    } catch (error) {
      logger.error('cron opus one-time migration FAILED — check the marker before assuming a retry', error);
    }
    timing('cron opus migration evaluated');

    // 2026-10-16 one-time ADDITIVE config.json rewrite: every `ui.threadheader`
    // lines array (base + each theme) that never mentions `dashboardLink` gets
    // the 📋 작업 로그 field — seeded or edited copies alike, since a seeded
    // config.json never sees new built-in defaults. Runs BEFORE loadConfig below
    // so this boot already renders it; marker in DATA_DIR, so an operator who
    // removes the link afterwards keeps it removed. The DATA_DIR PID lock
    // (acquirePidLock above) only excludes a second daemon boot; other
    // config.json writers (CLI setup, plugin saves) take no lock, so the
    // migration writes compare-and-swap and reports `contended` if they keep
    // changing the file. Non-fatal: a failure or contention writes no marker and
    // is retried next boot.
    try {
      const headerLink = migrateThreadHeaderDashboardLinkOnce({ configFile: CONFIG_FILE, dataDir: DATA_DIR });
      logger.info(
        `threadheader dashboardLink one-time migration: ${headerLink.outcome} (arrays changed ${headerLink.arraysChanged}, config=${CONFIG_FILE}, marker=${headerLink.markerFile})`,
      );
    } catch (error) {
      logger.warn(
        `threadheader dashboardLink one-time migration: failed (non-fatal, retried next boot): ${(error as Error).message}`,
      );
    }
    timing('threadheader dashboardLink migration evaluated');

    // Atlassian MCP v1 → v2 (see the module). Runs BEFORE loadConfig so this
    // boot already connects to v2; non-fatal, retried next boot. The .env files
    // loadConfig substitutes from are loaded first (deduped per process), so
    // `${VAR:-…}` resolves here exactly as it will there.
    try {
      loadDotenvForConfig(CONFIG_FILE);
      const atlassian = migrateAtlassianMcpV2({ configFile: CONFIG_FILE });
      logger.info(
        `Atlassian MCP v2 migration: ${atlassian.outcome}${atlassian.servers.length ? ` (servers ${atlassian.servers.join(', ')})` : ''} (config=${CONFIG_FILE})`,
      );
      if (atlassian.skipped.length) {
        logger.warn(
          `Atlassian MCP v2 migration: left ${atlassian.skipped.join(', ')} as they are — their URL or transport comes from the environment and names a retired v1 address; change URL and transport together by hand`,
        );
      }
    } catch (error) {
      logger.warn(`Atlassian MCP v2 migration: failed (non-fatal, retried next boot): ${(error as Error).message}`);
    }
    timing('Atlassian MCP v2 migration evaluated');

    // llmux-dependent boot steps (codex pin sync + model-catalog fetch) run
    // AFTER initAuthRuntimeDefault below — gating them on the static
    // `config.auth.mode` missed hosts that boot as ccp and only flip to
    // llmux via the runtime reachability probe (team-host dev: no grok in the
    // model list because the catalog was never fetched).

    // Run preflight checks
    const preflight = await runPreflightChecks();
    timing('Preflight checks completed');

    if (!preflight.success) {
      logger.error('Preflight checks failed! Fix the errors above before starting.');
      process.exit(1);
    }

    // Start CCT usage refresh scheduler (#641 M1-S1).
    // Periodically pumps TokenManager.fetchUsageForAllAttached — the tick
    // MUST NOT pass { force: true } (see src/oauth/usage-scheduler.ts).
    // Null is returned when USAGE_REFRESH_ENABLED=0 kills the feature flag.
    const usageRefreshScheduler: UsageRefreshScheduler | null = startUsageRefreshScheduler(tokenManager, {
      intervalMs: config.usage.refreshIntervalMs,
      timeoutMs: config.usage.fetchTimeoutMs,
      enabled: config.usage.refreshEnabled,
    });
    timing('Usage refresh scheduler wired');

    // OAuth refresh + auto-rotation scheduler is wired AFTER `new App`
    // below (#737 P0 hygiene fix) so we can pass `app.client` directly
    // to the rotation notifier — no late-binding closure required.
    let oauthRefreshScheduler: OAuthRefreshScheduler | null = null;

    logger.info('Starting Claude Code Slack bot', {
      debug: config.debug,
      useBedrock: config.claude.useBedrock,
      useVertex: config.claude.useVertex,
    });

    // Construct the SocketMode receiver explicitly (instead of `App({
    // socketMode: true })`) for three reasons:
    //   1. Raise `clientPingTimeout` above the 5s default — that default
    //      was producing false-positive disconnects that wedged the
    //      internal reconnect loop on team-host dev (PR #992).
    //   2. Honor `SLACK_LOG_LEVEL=debug` per-host (PR #990) and propagate
    //      it to the SocketMode receiver so wss lifecycle transitions are
    //      observable when the next incident hits.
    //   3. Expose `receiver.client` directly for the lifecycle observer
    //      below and the watchdog wired after `app.start()`.
    // `pingPongLoggingEnabled` keeps ping/pong visible in stderr.
    const slackLogLevel = process.env.SLACK_LOG_LEVEL === 'debug' ? LogLevel.DEBUG : LogLevel.INFO;
    const slackReceiver = new SocketModeReceiver({
      appToken: config.slack.appToken,
      clientPingTimeout: 30_000,
      pingPongLoggingEnabled: true,
      logLevel: slackLogLevel,
    });
    // `signingSecret` is spread in only when configured: Socket Mode verifies
    // no request signature (that is an HTTP-receiver concern). Bolt would
    // accept an explicit `undefined` identically — the spread keeps the option
    // object canonical so nothing downstream reads a declared-but-empty key.
    const app = new App({
      token: config.slack.botToken,
      ...signingSecretOption(config.slack.signingSecret),
      receiver: slackReceiver,
      logLevel: slackLogLevel,
    });

    // Diagnostic lifecycle observer (PR #990). Surfaces wss transitions
    // regardless of log level so the next incident has a paper trail.
    // Direct reference to `slackReceiver.client` — no internal-API cast
    // needed since we own the receiver.
    {
      const smClient = slackReceiver.client;
      const events = [
        'connecting',
        'authenticated',
        'connected',
        'disconnecting',
        'disconnected',
        'reconnecting',
        'unable_to_socket_mode_start',
        'error',
      ];
      for (const evt of events) {
        smClient.on(evt, (...args: unknown[]) => {
          // The error path can carry an Error instance; coerce so we get
          // message + code instead of `{}`.
          const first = args[0];
          const payload =
            first instanceof Error
              ? { name: first.name, message: first.message, code: (first as unknown as { code?: string }).code }
              : first && typeof first === 'object'
                ? first
                : { value: first };
          logger.info(`[socket-mode-diag] ${evt}`, payload as Record<string, unknown>);
        });
      }
      logger.info('[socket-mode-diag] lifecycle listeners attached');
    }

    // #653 M2 — Start CCT OAuth-token refresh scheduler. Hourly fan-out
    // force-refreshes every attached slot's access_token via
    // `TokenManager.refreshAllAttachedOAuthTokens`. Surfaces stale
    // refreshTokens as `refresh_failed` within 1h and keeps the card's
    // "OAuth refreshes in X" hint honest. Null when OAUTH_REFRESH_ENABLED=0.
    //
    // #737 — onAfterTick wires auto CCT rotation. Wired after `new App`
    // so we pass `app.client` directly (no late-binding closure). The
    // CAS commit primitive `applyTokenIfActiveMatches` re-validates the
    // active slot's lease count + target slot's eligibility inside the
    // same store.mutate that flips activeKeyId — preventing a TOCTOU
    // window between the evaluator's snapshot read and the commit.
    const slackClient: WebClient = app.client;
    oauthRefreshScheduler = startOAuthRefreshScheduler(tokenManager, {
      intervalMs: config.oauthRefresh.intervalMs,
      timeoutMs: config.oauthRefresh.fanOutTimeoutMs,
      enabled: config.oauthRefresh.enabled,
      onAfterTick: async () => {
        const outcome = await evaluateAndMaybeRotate(
          {
            loadSnapshot: () => tokenManager.getSnapshot(),
            applyTokenIfActiveMatches: (target, expected, precond) =>
              tokenManager.applyTokenIfActiveMatches(target, expected, precond),
          },
          {
            enabled: config.autoRotate.enabled,
            dryRun: config.autoRotate.dryRun,
            thresholds: {
              sevenDayMax: config.autoRotate.sevenDayMax,
            },
            // Reject candidates whose usage snapshot is older than 2× the
            // usage refresh interval. A stuck poller can't pin the rotation
            // decision on a stale resetsAt that has already elapsed upstream.
            usageMaxAgeMs: 2 * config.usage.refreshIntervalMs,
          },
        );
        if (outcome.kind === 'rotated') {
          logger.info('Auto CCT rotated', {
            from: outcome.from?.name,
            to: outcome.to.name,
            sevenDayResetsAt: outcome.to.sevenDayResetsAt,
          });
          await notifyAutoRotation(slackClient, { from: outcome.from, to: outcome.to });
        } else if (outcome.kind === 'noop') {
          logger.debug('Auto CCT rotation no-op', {
            reason: outcome.reason,
            active: outcome.active?.name,
          });
        } else if (outcome.kind === 'skipped') {
          logger.info('Auto CCT rotation skipped', { reason: outcome.reason });
        } else if (outcome.kind === 'dry-run') {
          logger.info('Auto CCT rotation dry-run', {
            would: outcome.would,
            from: outcome.from?.name,
            to: outcome.to?.name,
          });
        }
      },
    });
    timing('OAuth refresh scheduler wired');

    // #774 — the bot's Slack text in each user's display language: every
    // Web API call and respond() is translated on the way out, in the language
    // of the request's user (the middleware below) or of the turn (the stream
    // executor). Korean users' text passes through untouched.
    const displayLangOf = (userId: string) => userSettingsStore.getUserDisplayLanguage(userId);
    installSlackDisplayTranslation(displayLangOf);
    installRespondTranslation(app);
    app.use(displayLangMiddleware(displayLangOf));

    // Log ALL incoming events (before any handler)
    type SlackEventBody = {
      type?: string;
      event?: { type?: string; channel?: string; user?: string };
    };
    type SlackEventPayload = { type?: string; channel?: string; user?: string };
    app.use(async ({ payload, body, next }) => {
      const bodyShape = body as SlackEventBody;
      const payloadShape = payload as SlackEventPayload;
      const eventType = bodyShape?.type || 'unknown';
      const eventSubtype = bodyShape?.event?.type || payloadShape?.type || 'unknown';
      logger.debug(`🔔 SLACK EVENT RECEIVED: ${eventType}/${eventSubtype}`, {
        bodyType: bodyShape?.type,
        eventType: bodyShape?.event?.type,
        payloadType: payloadShape?.type,
        channel: bodyShape?.event?.channel || payloadShape?.channel,
        user: bodyShape?.event?.user || payloadShape?.user,
      });
      await next();
    });

    timing('Slack App initialized');

    // Load config from config.json (mcpServers + plugin + agents + claude.env + a2t)
    const appConfig = loadConfig(CONFIG_FILE);
    timing('Config loaded');

    // Remote execution nodes (#1529): the registration switch. Off (the default), the node routes and `agent install`
    // do not exist and no remote-node code is loaded. Read once; a change needs a restart.
    setRemoteNodesConfig(parseRemoteNodesConfig(appConfig.remoteNodes, (message) => logger.warn(message)));
    if (isNodeRegistrationOn()) timing(`Remote node registration on (nodes dial ${getRemoteNodesConfig().publicUrl})`);
    // #1534 (RN-5) — dispatch: an admin's placed cards run on their nodes. A turn someone other than the node's owner
    // speaks in reaches the node only once the owner got this DM (V5.6).
    // RN-8 (#1539) — the node cards' conversation mirror: installed here, before the app starts taking messages, so no
    // node turn runs without it; the readers below read a node card's conversation only from it, proven.
    let nodeCardConversations: NodeCardMirror | undefined;
    if (isNodeDispatchOn()) {
      setNodeOwnerNotifier(async (notice) => {
        await app.client.chat.postMessage({ channel: notice.owner, text: nodeOwnerNoticeText(notice) });
      });
      timing('Remote node dispatch on (admin placements only)');
      try {
        const { getRemoteNodeServices } = await import('./remote-node/services');
        const loaded = await getRemoteNodeServices().conversationMirror();
        if (!loaded) throw new Error('the conversation mirror is off although both switches are on');
        nodeCardConversations = loaded;
        setNodeCardMirror(nodeCardConversations);
        // N5 — the proofs of the last day's sessions are checked against the bytes before anything reads them (the
        // restart redelivery reads them when the sessions load, below); the rest are checked when first asked.
        await loaded.warm({ sinceMs: 24 * 60 * 60_000, budgetMs: 20_000 });
        timing('Node cards’ conversation mirror on');
      } catch (error) {
        // N9 — never this host's own file of a node card's session instead: its conversation is not read here.
        setNodeCardMirror(unavailableNodeCardMirror('the conversation mirror did not start on this host'));
        logger.error('The node cards’ conversation mirror did not load — their conversations are not read here', {
          error: (error as Error)?.message ?? String(error),
        });
      }
    }
    // Review R1 of #1680 (K4) — a node card's summary fork staged by a run that died is removed now, whatever the
    // switches say (only our own folders, older than a fork can run).
    try {
      const swept = sweepStaleNodeForkStages();
      if (swept > 0) logger.info('Staged node-card forks of a previous run removed', { swept });
    } catch (error) {
      logger.warn('The staged node-card forks could not be swept', { error: (error as Error)?.message });
    }
    // Node turns' GitHub tokens a previous run left usable are revoked now, whatever the switch says (#1531): no turn
    // outlives a restart. Only the ledger is read — with none on disk nothing of the remote code is loaded.
    void sweepNodeGitTokensAtStart(DATA_DIR).then(
      (swept) => {
        if (swept?.unrecoverable) {
          logger.error('The node git-token ledger is unreadable — its tokens could not be revoked at start', swept);
        } else if (swept && swept.revoked + swept.pending > 0) {
          logger.info('Node turns’ git tokens of the previous run revoked', swept);
        }
      },
      (error: Error) => logger.error('The node git-token ledger could not be swept at start', { error: error?.name }),
    );

    // Install UI surface composition overrides (config.json#ui) — single
    // injection point for @soma/slack/surface-config (thread header /
    // turn-end card / dashboard card header). See docs/ui-surfaces.md and
    // config.default.json for the schema + inspectable defaults.
    const uiConfigResult = setUiSurfacesConfig(appConfig.ui);
    for (const warning of uiConfigResult.warnings) {
      logger.warn(`config.json#ui: ${warning}`);
    }
    if (appConfig.ui) {
      timing(`UI surface config applied (${Object.keys(uiConfigResult.config).length} surfaces overridden)`);
    }
    // Work queues (.prd/36 v2): a lane exists from its first entry; `config.json#workQueues` only pins lanes to list
    // while empty. The MCP and the host re-read it when the file changes, so this only reports what it says now.
    const pinnedLanes = readPinnedQueuesFromConfigFile(CONFIG_FILE, (message) => logger.warn(message));
    timing(`Work queues pinned: ${pinnedLanes().join(', ') || 'none'}`);

    // The one injection point for the dashboard deep link: the thread header
    // `dashboardLink` field and the user-started thread link both resolve
    // through it (undefined = viewer not listening = no link).
    setThreadHeaderProviders({
      getDashboardSessionUrl,
      // 스레드 태스크 카드 (.prd/21): the owner's thread card (by default their dashboard's task card), and the
      // session's numbers and tasks for its fields.
      ...threadCardProviders(userSettingsStore),
    });

    // Install operator-controlled additional env (config.json#claude.env)
    // BEFORE any ClaudeHandler / SDK consumers are constructed, so every
    // subsequent buildQueryEnv() call across all 7 callsites in the repo
    // (claude-handler ×2, conversation/* ×3, slack/z/topics/*) sees the
    // installed env. Hot reload is intentionally not supported — operators
    // must restart after editing config.json#claude.env.
    const claudeEnv = appConfig['claude.env'] ?? {};
    setQueryEnvAdditional(claudeEnv);
    const claudeEnvKeys = Object.keys(claudeEnv);
    if (claudeEnvKeys.length > 0) {
      // Keys-only — values are operator-supplied and may be secrets.
      timing(`claude.env applied (${claudeEnvKeys.length} vars): [${claudeEnvKeys.join(', ')}]`);
    }

    // Resolve the runtime auth backend (#llmux runtime switch) BEFORE any
    // dispatch: persisted data/auth-runtime.json > AUTH_MODE env > llmux
    // boot probe (reachable -> llmux default; down -> legacy ccp). The mode
    // stays runtime-mutable afterwards via the `auth` command / card.
    const authState = await initAuthRuntimeDefault((baseUrl) => isLlmuxUp(baseUrl));
    timing(
      authState.mode === 'llmux'
        ? `Auth runtime: llmux -> ${authState.llmux.baseUrl} (runtime-switchable via \`auth\`)`
        : 'Auth runtime: ccp (legacy CCT slot leases; runtime-switchable via `auth`)',
    );

    // llmux-dependent boot steps — gated on the RUNTIME auth mode resolved
    // above (NOT the static config.auth.mode, which is `ccp` on hosts that
    // rely on the boot probe to default to llmux). Both are fail-soft.
    if (authState.mode === 'llmux') {
      // Align the local llmux codex pin with gpt-5.6-sol (the `gpt` alias
      // target; it was the default model until 2026-11-19). gpt-* ids only
      // ROUTE via llmux; the upstream slug is pinned in llmux's own config,
      // which deploys never touch. A stale gpt-5.5 pin would serve a
      // 272k-input model under soma-work's 372k window math.
      const llmuxSync = await syncLlmuxCodexModel({ baseUrl: authState.llmux.baseUrl });
      if (llmuxSync.status === 'failed') {
        logger.warn(
          `llmux codex pin sync FAILED (${llmuxSync.error}) — verify codex.default_model is ${GPT_5_6_UPSTREAM_SLUG} in the llmux config, or gpt-5.6 sessions will overrun the upstream window`,
        );
      } else {
        logger.info(
          `llmux codex pin sync: ${llmuxSync.status}${llmuxSync.before ? ` (before=${llmuxSync.before}${llmuxSync.after ? `, after=${llmuxSync.after}` : ''})` : ''}`,
        );
      }
      timing('llmux codex pin sync evaluated');

      // 2026-12-03 one-time pass: rotate every person's llmux key once, now that `key` hands keys out only to people
      // an admin turned on. The copies people took home die; the new secrets are stored for their soma-work work
      // (per-person metering continues) and sent to nobody. Before Slack starts, so no turn runs on an old secret.
      // Fail-soft: llmux trouble leaves the marker unwritten (or partial) and the next boot retries.
      try {
        const rotation = await rotateLlmuxTenantKeysOnce({
          dataDir: DATA_DIR,
          profileOf: (userId) => {
            const settings = userSettingsStore.getUserSettings(userId);
            return { name: settings?.slackName, email: settings?.email };
          },
          // A key llmux refused stays a pending revocation on the Claude Code 키 tab (다시 교체), for someone switched
          // off; a rotated or revoked key leaves nothing pending.
          onResult: (userId, result) => {
            if (result !== 'failed') userSettingsStore.setLlmuxKeyRevokePending(userId, false);
            else if (!userSettingsStore.getLlmuxKeyAccess(userId))
              userSettingsStore.setLlmuxKeyRevokePending(userId, true);
          },
        });
        const summary = `llmux tenant key one-time rotation: ${rotation.outcome} (rotated ${rotation.rotated.length}, revoked ${rotation.revoked.length}, failed ${rotation.failed.length}${rotation.failed.length ? ` [${rotation.failed.join(', ')}]` : ''}, untouched llmux keys ${rotation.untouched.length}${rotation.untouched.length ? ` [${rotation.untouched.map((k) => `${k.id} ${k.name}`).join('; ')}]` : ''}${rotation.reason ? `, reason=${rotation.reason}` : ''}, marker=${rotation.markerFile})`;
        if (
          rotation.outcome === 'partial' ||
          rotation.outcome === 'gave-up' ||
          rotation.outcome === 'llmux-unreachable' ||
          rotation.outcome === 'marker-unreadable'
        ) {
          logger.warn(summary);
        } else {
          logger.info(summary);
        }
      } catch (error) {
        logger.warn(
          `llmux tenant key one-time rotation: failed (non-fatal, retried next boot): ${(error as Error).message}`,
        );
      }
      timing('llmux tenant key one-time rotation evaluated');
    }

    // Fetch the llmux model catalog (GET /llmux/models) so catalog models
    // (grok-4.5 et al) are selectable from the first turn. Always wires the
    // fetcher (live runtime settings) so a later runtime switch to llmux
    // can populate the catalog via TTL background refreshes; the boot fetch
    // itself runs only in llmux mode. Fail-soft — boot never blocks.
    await bootModelCatalog(authState.mode);
    timing('llmux model catalog boot evaluated');

    // Initialize MCP manager from config.json#mcpServers.
    // Empty section ⇒ start with no remote MCP servers; default/internal
    // servers (llm, agent, model-command, …) are still provisioned by
    // McpServerFactory inside the manager.
    const mcpManager = McpManager.fromParsedServers(appConfig.mcpServers ?? {});
    const mcpConfig = mcpManager.loadConfiguration();
    timing(`MCP config loaded (${mcpConfig ? Object.keys(mcpConfig.mcpServers).length : 0} servers)`);

    // Before plugin init: private marketplace fetches use `gh`, which needs the GITHUB_TOKEN auto-refresh sets.
    // Initialize GitHub App authentication and auto-refresh if configured
    if (isGitHubAppConfigured()) {
      await discoverInstallations();
      timing('GitHub installations discovered');

      // Start auto-refresh for GitHub App tokens
      const githubAuth = getGitHubAppAuth();
      if (githubAuth) {
        try {
          await githubAuth.startAutoRefresh();
          timing('GitHub App token auto-refresh started');
          logger.info('GitHub App token auto-refresh initialized');
        } catch (error) {
          logger.error('Failed to start GitHub App token auto-refresh:', error);
        }
      }
    }

    // Initialize Plugin manager
    const pluginManager = new PluginManager(appConfig.plugin || {}, PLUGINS_DIR, undefined, BUNDLED_PLUGINS);
    try {
      await pluginManager.initialize();
      mcpManager.setPluginManager(pluginManager);
      timing(`Plugins initialized (${pluginManager.getResolvedPlugins().length} plugins)`);
    } catch (error) {
      logger.error('Plugin initialization failed (non-critical, using fallback)', error);
    }

    // Initialize A2T service (audio-to-text transcription, non-critical)
    try {
      const a2tConfig = appConfig.a2t || {};
      if (a2tConfig.enabled !== false) {
        const a2t = await initA2tService(a2tConfig);
        if (a2t) {
          timing(`A2T service initialized (${a2t.getStatus().state})`);
        } else {
          timing('A2T service unavailable (Python/faster-whisper not installed)');
        }
      } else {
        timing('A2T service disabled by configuration');
      }
    } catch (error) {
      logger.warn('Failed to start A2T service (non-critical)', error);
    }
    // 받아쓰기 — live dictation (local Whisper or cloud streaming STT): configure routes + warm local worker when needed.
    {
      const a2tConfig = appConfig.a2t || {};
      const dictationProvider = a2tConfig.dictation?.provider ?? process.env.SOMA_DICTATION_PROVIDER ?? 'auto';
      setDictationConfig(a2tConfig.dictation, a2tConfig.enabled !== false);
      const needsLocalWorker = dictationProvider !== 'deepgram' && dictationProvider !== 'openai';
      if (a2tConfig.enabled !== false && a2tConfig.dictation?.enabled !== false && needsLocalWorker) {
        const localModel =
          dictationProvider === 'local' || dictationProvider === 'auto'
            ? (a2tConfig.dictation?.model ?? a2tConfig.model)
            : a2tConfig.model;
        void initDictationA2tService({ ...a2tConfig, ...(localModel ? { model: localModel } : {}) }).then((d) => {
          if (d) logger.info('Dictation A2T ready', { status: d.getStatus().state });
        });
      }
    }

    // Initialize AgentManager if agents are configured (Trace: docs/current/plans/multi-agent/trace.md, S2)
    let agentManager: import('./agent-manager').AgentManager | undefined;
    if (appConfig.agents && Object.keys(appConfig.agents).length > 0) {
      const { AgentManager } = await import('./agent-manager');
      agentManager = new AgentManager(appConfig.agents, mcpManager);
      timing(`AgentManager created (${Object.keys(appConfig.agents).length} agents configured)`);
    }

    // Initialize handlers
    const claudeHandler = new ClaudeHandler(mcpManager);
    // Plugin paths are now resolved dynamically via mcpManager.getPluginManager()?.getPluginPaths()
    // inside ClaudeHandler.getEffectivePluginPaths() — no static injection needed.
    // Inject agent configs into ClaudeHandler's McpConfigBuilder
    if (appConfig.agents && Object.keys(appConfig.agents).length > 0) {
      claudeHandler.setAgentConfigs(appConfig.agents);
    }
    timing('ClaudeHandler initialized');

    // Initialize dispatch service with ClaudeHandler for unified auth
    initializeDispatchService(claudeHandler);
    timing('DispatchService initialized with ClaudeHandler');

    const slackHandler = new SlackHandler(app, claudeHandler, mcpManager);
    timing('SlackHandler initialized');

    // Initialize Slack workspace URL and bot display name
    try {
      const slackApi = slackHandler.getSlackApi();
      const authContext = await slackApi.getAuthContext();
      const { setSlackWorkspaceUrl } = await import('./turn-notifier');
      setSlackWorkspaceUrl(authContext.url);
      if (authContext.botName) {
        const { setBotDisplayName } = await import('./slack/tool-formatter');
        setBotDisplayName(authContext.botName);
      }
      // SSOT 2026-10-29 T8 — the dashboard's chat names the answers after the
      // bot as Slack shows it (users.info: display name, else real name — not
      // the auth.test handle). Off the startup path; on failure the handle.
      setDashboardBotName(authContext.botName);
      void slackApi
        .getUserProfile(authContext.userId)
        .then((p) => {
          if (p.displayName && p.displayName !== authContext.userId) setDashboardBotName(p.displayName);
        })
        .catch(() => {});
      timing(`Slack workspace URL: ${authContext.url}, bot: ${authContext.botName ?? 'unknown'}`);
    } catch (error) {
      logger.error('Failed to initialize Slack workspace URL — thread permalinks will be unavailable', error);
    }

    // Setup event handlers
    slackHandler.setupEventHandlers();
    timing('Event handlers setup');

    // Load saved sessions from previous run
    const loadedSessions = slackHandler.loadSavedSessions({ hostRebooted });
    // A reboot the load holds nothing for (a graceful stop before it, or SOMA_CRASH_AUTORESUME) is settled now: a
    // start that dies before the recovery passes must not make the next one hold what this one would resume.
    settleRebootUnlessHeld(slackHandler, {
      hostRebooted,
      settleRebootRecovery: () => settleHostBootRecovery(DATA_DIR),
    });
    timing(`Sessions loaded (${loadedSessions} restored)`);
    if (loadedSessions > 0) {
      logger.info(`Restored ${loadedSessions} sessions from previous run`);
    }

    // Load pending forms from previous run
    const loadedForms = slackHandler.loadPendingForms();
    timing(`Pending forms loaded (${loadedForms} restored)`);
    if (loadedForms > 0) {
      logger.info(`Restored ${loadedForms} pending forms from previous run`);
    }

    // Initialize conversation recorder
    initRecorder();
    timing('Conversation recorder initialized');

    // Backfill conversationIds for sessions that lost them across restarts
    const backfilled = await claudeHandler.getSessionRegistry().backfillConversationIds();
    if (backfilled > 0) {
      logger.info(`Backfilled ${backfilled} session conversationIds from conversation storage`);
    }
    timing('ConversationId backfill complete');

    // Connect dashboard: session accessor + real-time WebSocket broadcast on state changes
    setDashboardSessionAccessor(() => claudeHandler.getAllSessions());
    // .prd/39 S6 — the board places a card by what the host holds in memory (a turn held, a goal driven, a restart
    // resume pending), not only by the display activity.
    setDashboardGoalRuntime((sessionKey) => slackHandler.goalBoardRuntimeOf(sessionKey));
    claudeHandler.getSessionRegistry().setActivityStateChangeCallback(() => broadcastSessionUpdate());
    // Connect dashboard: the process monitor — each session's Claude Code process and every process under it on this
    // node (the card's CPU · 메모리 chip, the 프로세스 tab with pause · resume). Samples every 5 s while one is alive.
    {
      const monitor = startProcessMonitor();
      // The CPU cap on each task: its owner's (100% — one core — by default, none for an admin, the settings page's
      // 작업 큐 tab per person). The monitor holds a task over it with a duty cycle (src/process-monitor/cpu-throttler.ts).
      const cpuLimits = new UserCpuLimits(DATA_DIR, isAdminUser);
      setActiveCpuLimits(cpuLimits);
      // #1535 (D5) — a card on its owner's personal node has none: nothing of it runs here.
      monitor.setCpuCaps((key) => taskCpuCap(cpuLimits, claudeHandler.getSessionRegistry().getSessionByKey(key)));
      setDashboardProcessSource(monitor);
      // The work workers (this node, for now) and the nickname each is read by — the settings page's 작업 워커 tab;
      // the task card's node badge shows the nickname (src/process-monitor/worker-nicknames.ts).
      setActiveWorkerNicknames(new WorkerNicknames(DATA_DIR));
      setWorkerNodeSource(monitor);
      // #1555 — what a task leaves behind is soma-work's to account for: every task process is recorded (with its
      // owner and title) so a restart finds it again and a closed card's leftovers still show; a process that lost its
      // parent while working in a task folder ({BASE_DIRECTORY}/{userId}/…) is found by a scan every minute. The main
      // node view lists them by task and kills them (src/conversation/node-process-routes.ts).
      const registry = claudeHandler.getSessionRegistry();
      const leftovers = new LeftoverBook({
        file: path.join(DATA_DIR, LEFTOVERS_FILE),
        lookup: (key) => {
          const s = registry.getSessionByKey(key);
          return s?.ownerId ? { ownerId: s.ownerId, ownerName: s.ownerName, title: s.title } : undefined;
        },
      });
      const cwdReader = createCwdReader(process.platform, runReadOnly);
      const baseDirs = taskBaseDirs(config.baseDirectory);
      const keeper = new LeftoverKeeper({
        monitor,
        book: leftovers,
        scan:
          cwdReader && baseDirs.length > 0 && typeof process.getuid === 'function'
            ? { runPs: (args) => runReadOnly('ps', args), readCwds: cwdReader, baseDirs, uid: process.getuid() }
            : undefined,
        // The task that worked in a stray's session folder: a live one, else a closed one the archive kept (90 days).
        taskOfFolder: (ownerId, folder) =>
          findTaskOfFolder(
            ownerId,
            folder,
            [...claudeHandler.getAllSessions()].map(([sessionKey, s]) => ({ ...s, sessionKey })),
            getArchiveStore().listRecent(90 * 24 * 60 * 60 * 1000),
          ),
        logger,
      });
      keeper.start();
      getClaudeChildProcessRegistry().onShutdown?.(() => leftovers.flush());
      setNodeProcessSource({
        fresh: (maxAgeMs) => monitor.fresh(maxAgeMs),
        terminateMany: (inputs) => monitor.terminateMany(inputs),
        inspect: (input) => monitor.inspect(input),
        book: leftovers,
        scanNow: () => keeper.scanNow(),
      });
    }

    // user-memory-store, user-settings-store, AND user-skill-store mutate
    // SSOT fields that feed the cached system prompt but live outside the
    // stream-executor reset points. Injecting the registry here avoids a
    // cyclic import.
    {
      const registry = claudeHandler.getSessionRegistry();
      const invalidate = (userId: string): void => {
        registry.invalidateSystemPromptForUser(userId);
      };
      userMemoryStore.setMemoryPromptInvalidationHook(invalidate);
      setHierarchicalMemoryPromptInvalidationHook(invalidate);
      setSettingsPromptInvalidationHook(invalidate);
      // Auto-update memory on session sleep/expiry: run a best-effort LLM
      // "dreaming" pass that promotes recent episodic observations into the
      // owner's durable L1 memory. Fire-and-forget; never blocks cleanup.
      registry.setOnSessionConsolidateHook((ownerId: string) => {
        void consolidateUserMemory(ownerId);
      });
      // Personal skills are injected into every system prompt by
      // `prompt-builder.ts`, so create/update/delete/rename mutations must
      // also drop cached snapshots for the affected user. (#774)
      setSkillPromptInvalidationHook(invalidate);
    }

    // Connect dashboard: task accessor — the session's task ledger (SSOT
    // 2026-10-22 T7/T8: ids, elapsed time, tool calls; kept across TodoWrite
    // list replacements and the TodoManager's post-turn cleanup).
    setDashboardTaskAccessor((sessionKey: string) => {
      const session = claudeHandler.getSessionRegistry().getSessionByKey(sessionKey);
      return session?.taskLedger ? ledgerTasks(session.taskLedger) : undefined;
    });

    // Connect dashboard: stop handler (abort running session). Dashboard
    // stop is an explicit user action, so tag `user-stop` to keep the
    // notification gate quiet (the dashboard itself shows the result).
    // With `pauseGoalId` (the owner confirmed it on the card) the running goal is paused FIRST: a stopped turn's
    // end drives a running goal, which would start its next turn and undo the stop. A refused pause throws and
    // nothing is stopped.
    setDashboardStopHandler(
      createDashboardStopHandler({
        pauseGoalForStop: (key, goalId) => slackHandler.pauseGoalForStop(key, goalId),
        abort: (key) => slackHandler.getRequestCoordinator().abortSession(key, 'user-stop'),
        logger,
      }),
    );

    // Connect dashboard: close handler (terminate session). An epic's close stops its running
    // children first (#854); a child's close is its epic's event.
    setDashboardCloseHandler(
      createDashboardCloseHandler({
        getSession: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
        terminate: (key) => claudeHandler.terminateSession(key),
        getChildTasks: (parentTaskId) => claudeHandler.getSessionRegistry().getChildTasks(parentTaskId),
        markClosedByParent: (key) => claudeHandler.getSessionRegistry().markClosedByParent(key),
        recordChildClosed: (key) => claudeHandler.getSessionRegistry().recordEpicChildClosed(key),
        markClosing: (key, closing) => claudeHandler.getSessionRegistry().markClosing(key, closing),
        keyOf: (s) =>
          s.channelId ? claudeHandler.getSessionRegistry().getSessionKey(s.channelId, s.threadTs) : undefined,
        isRunning: (key) => slackHandler.getRequestCoordinator().isRequestActive(key),
        abort: (key) => slackHandler.getRequestCoordinator().abortSession(key, 'user-stop'),
        logger,
      }),
    );

    // Connect dashboard: trash handler (hide session from dashboard)
    setDashboardTrashHandler(async (sessionKey: string) => {
      claudeHandler.getSessionRegistry().trashSession(sessionKey);
      logger.info('Dashboard: trashed session', { sessionKey });
    });

    // Connect dashboard: task star + revive (SSOT 2026-10-30). Star pins and
    // keeps a session alive (and wakes a sleeping one); revive wakes a
    // sleeping session or restores an archived one — only when its transcript
    // and cwd prove the conversation can continue (restoreArchivedCard — a node card by its node’s mirror).
    // #1031 ⑤ — a wake from the dashboard repaints the header that said 💤 Sleep
    // (a wake by message needs nothing: its turn repaints the header).
    const repaintIfRevived = <T extends { ok: boolean; revived?: boolean; sessionKey?: string }>(outcome: T): T => {
      if (outcome.ok && outcome.revived && outcome.sessionKey) {
        const session = claudeHandler.getSessionRegistry().getSessionByKey(outcome.sessionKey);
        if (session) slackHandler.requestThreadSurfaceRender(session);
      }
      return outcome;
    };
    setDashboardLifecycleHandler({
      star: (sessionKey, starred) =>
        repaintIfRevived(claudeHandler.getSessionRegistry().setStarred(sessionKey, starred)),
      revive: (sessionKey) => repaintIfRevived(claudeHandler.getSessionRegistry().reviveSession(sessionKey)),
      // RN-8b (#1626) — a node card is proven by its node's mirror (no main folder), its node checked again right before
      // the insert (review R2 of #1680, L1); any other card as before.
      restore: async (archived) => {
        const outcome = await restoreArchivedCard(
          archived,
          { incidentChannelIds: getIncidentTrustedSource()?.channelIds },
          (cwd) => claudeHandler.getSessionRegistry().restoreArchivedSession(archived, cwd),
        );
        if (!outcome.ok) {
          logger.warn('Dashboard: archived session not restorable', {
            sessionKey: archived.sessionKey,
            archivedAt: archived.archivedAt,
            code: outcome.code,
          });
        }
        return outcome;
      },
    });

    // The composer's files go up one by one; a retry reuses what Slack already took (#488).
    const uploadSteerFiles = createSlackSteerUploader(app.client);
    // Connect dashboard: command handler (inject message as if user typed in Slack)
    /** Returns the injected message's identity (channel + ts), undefined when nothing was sent. */
    const injectDashboardMessage = async (
      sessionKey: string,
      message: string,
      onSent?: (sent: { channel: string; ts: string }) => void,
      attachments: NewTaskAttachment[] = [],
      /** The signed-in user who sent it (SSOT 2026-11-02); none (a viewer token, the owner's own compact) is the owner. */
      actorUserId?: string,
      /** #785 — the ref the panel gave its pending copy; recorded on the turn this send becomes. */
      clientRef?: string,
      /**
       * #853 — `onAccepted`: called once the message is taken (its turn reaches the model, or it is
       * queued behind a running turn) — `handleMessage` resolves only after the whole run.
       * `verbatim`: the host's own words, dispatched as written (no command routing, no `!`
       * steer, never pushed into a running turn — its own turn, like a goal's opening).
       * `hostTurn` (#854, with `verbatim`): soma-work's words, not the sender's — an epic's wake or its
       * word to a child. It answers no open question, revises no waiting plan, and is recorded as soma-work's.
       */
      extra: {
        onAccepted?: () => void;
        verbatim?: true;
        hostTurn?: true;
        echoLabel?: string;
        /** Z 2026-11-27 — an admin in 관리자 모드 sent it: the #767 gate runs it without the owner's approval. */
        adminMode?: true;
      } = {},
    ): Promise<{ channel: string; ts: string } | undefined> => {
      const session = claudeHandler.getSessionByKey(sessionKey);
      if (!session) {
        logger.warn('Dashboard command: session not found', { sessionKey });
        return undefined;
      }
      // The message enters the thread as its sender's, as if they had typed it
      // there: a Slack turn runs as the user who wrote it (SSOT 2026-11-02).
      const sender = actorUserId || session.ownerId;
      // Post the user's message to the Slack thread so it's visible,
      // styled as a quote block with dashboard origin indicator.
      // Validate required fields before attempting Slack echo — fail fast on programming errors
      if (!session.channelId || !session.threadTs) {
        logger.error('Dashboard echo: missing channelId or threadTs', {
          sessionKey,
          channelId: session.channelId,
          threadTs: session.threadTs,
        });
        return undefined;
      }

      // The composer's files (T1.5) go into the thread first — the pipeline
      // reads them from Slack like files the user attached there. A failed
      // upload fails the instruction (the dashboard offers a retry); it is
      // never sent without the files the user meant it to carry.
      const files = attachments.length
        ? await uploadSteerFiles(session.channelId, session.threadTs, attachments)
        : undefined;
      // A files-only instruction still echoes a line (a section needs text).
      const echoed = message.trim() ? message : `📎 ${attachments.length}개 파일`;

      let echoTs: string | undefined;
      try {
        const echoResult = await app.client.chat.postMessage({
          channel: session.channelId,
          thread_ts: session.threadTs,
          text: echoed.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
          blocks: [
            {
              type: 'context',
              elements: [{ type: 'mrkdwn', text: extra.echoLabel ?? `💬 *<@${sender}>* via Dashboard` }],
            },
            {
              type: 'section',
              text: { type: 'plain_text', text: echoed.length > 3000 ? `${echoed.slice(0, 2997)}...` : echoed },
            },
          ],
        });
        echoTs = echoResult.ts as string | undefined;
      } catch (err) {
        logger.warn('Dashboard: failed to echo user message to Slack', { sessionKey, error: err });
      }

      const dashboardSay = async (args: any) => {
        const text = typeof args === 'string' ? args : args?.text;
        const result = await app.client.chat.postMessage({
          channel: session.channelId,
          text: text || ' ',
          thread_ts: typeof args === 'string' ? session.threadTs : args?.thread_ts || session.threadTs,
          blocks: typeof args === 'string' ? undefined : args?.blocks,
          attachments: typeof args === 'string' ? undefined : args?.attachments,
        });
        return { ts: result.ts as string | undefined };
      };
      if (!echoTs) {
        logger.warn('Dashboard echo: using fabricated timestamp (echo failed or was skipped)', { sessionKey });
      }
      const ts = echoTs || String(Date.now() / 1000);
      onSent?.({ channel: session.channelId, ts });
      const unwatch = extra.onAccepted
        ? slackHandler.onTurnAccepted(session.channelId, ts, extra.onAccepted)
        : undefined;
      const route = injectedRouteContext(extra, actorUserId, session);
      try {
        await slackHandler.handleMessage(
          {
            type: 'message',
            channel: session.channelId,
            thread_ts: session.threadTs,
            text: message,
            user: sender,
            ts,
            ...(files ? { files } : {}),
            ...(clientRef ? { dashboardClientRef: clientRef } : {}),
            // #1533 — on a node card, a send with no signed-in actor runs as the owner but is marked `actorUnknown`
            // (no owner's sandbox-off for it); any other card's route context is as before #1533.
            ...(route ? { routeContext: route } : {}),
          } as any,
          dashboardSay,
        );
      } finally {
        unwatch?.();
      }
      logger.info('Dashboard: command sent to session', {
        sessionKey,
        messageLength: message.length,
        files: attachments.length,
      });
      return { channel: session.channelId, ts };
    };
    setDashboardCommandHandler(async (sessionKey, message, attachments, actorUserId, clientRef, opts) => {
      await injectDashboardMessage(
        sessionKey,
        message,
        undefined,
        attachments,
        actorUserId,
        clientRef,
        opts?.adminMode ? { adminMode: true } : {},
      );
    });
    // A command the panel sends that only answers (`/help`, `/model opus` …): the route tells the panel its answer
    // is in the Slack thread (the composer's `/` menu offers them — 2026-11-04).
    setDashboardCommandClassifier((text, user) => slackHandler.classifyInstruction(text, user));

    // Connect dashboard: the session's follow-up queue on the panel
    // (<ui-agent-steering>, batch 2) — Send now / Retry / Cancel through the
    // Slack controls' own handlers, Edit through editQueued, and every committed
    // queue change pushes that session to the open panels.
    setDashboardFollowupHandler({
      view: (sessionKey) => slackHandler.getFollowupView(sessionKey),
      busy: (sessionKey) => slackHandler.isFollowupTurnBusy(sessionKey),
      chainOpen: (sessionKey) => slackHandler.isChainOpen(sessionKey),
      act: (request) => slackHandler.handleDashboardFollowupAction(request),
    });
    slackHandler.setFollowupChangeListener((sessionKey) => scheduleLiveSessionUpdate(sessionKey));
    // #1466 — a dashboard send's stage moved (received, queued, starting, model received): its card goes to the panels.
    setInstructionProgressListener((sessionKey) => scheduleLiveSessionUpdate(sessionKey));

    // Connect dashboard: model switch (SSOT 2026-10-22 T4/T5) — representative
    // models only; a context above the target's auto-compact threshold is
    // compacted on the current model first (the owner's own `compact --yes`,
    // echoed to the thread like any dashboard message) and the switch lands
    // at that compact's boundary.
    setDashboardModelHandler((sessionKey: string, nickname: string) =>
      switchSessionModel(sessionKey, nickname, {
        ...productionModelCatalogDeps(),
        getSession: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
        isRequestActive: (key) => slackHandler.getRequestCoordinator().isRequestActive(key),
        currentAutoCompact: (session) =>
          resolveEffectiveAutoCompact(session, session.ownerId || '', userSettingsStore).tokens,
        // `handleMessage` returns as soon as the follow-up queue holds the
        // command when another turn has the slot — the compact is still ahead
        // then, and the switch keeps waiting for it (review R3-2).
        dispatchCompact: async (key, onSent) => {
          const sent = await injectDashboardMessage(key, 'compact --yes', onSent);
          return sent && slackHandler.isFollowupPending(sent.channel, sent.ts) ? 'queued' : 'settled';
        },
        isCompactQueued: ({ channel, ts }) => slackHandler.isFollowupPending(channel, ts),
        save: () => claudeHandler.saveSessions(),
        broadcast: () => broadcastSessionUpdate(),
      }),
    );

    // Connect dashboard: shared project memory (SSOT 2026-10-23 T4) — projects
    // come from the channel registry's repo mapping; a change clears the cached
    // prompt of the sessions in channels mapped to that repo.
    setProjectRepoSource(() => {
      const byRepo = new Map<string, string[]>();
      for (const ch of getAllChannels()) {
        for (const repo of ch.repos) byRepo.set(repo, [...(byRepo.get(repo) ?? []), ch.name]);
      }
      return [...byRepo].map(([repo, channels]) => ({ repo, channels }));
    });
    getProjectMemoryStore().setInvalidationHook((slug) => {
      const sameRepo = (repo: string) => {
        try {
          return normalizeProjectSlug(repo) === slug;
        } catch {
          return false;
        }
      };
      claudeHandler
        .getSessionRegistry()
        .invalidateSystemPromptWhere((session) => (getChannel(session.channelId)?.repos ?? []).some(sameRepo));
    });

    // Connect dashboard: personal settings (SSOT 2026-10-23 T2) — the same
    // validators / `/z` apply functions the Slack commands use.
    setSettingsRegistry(productionSettingsRegistry());

    // Connect dashboard: the settings page's 스킬 tab (#1079) — the environment plugins of the
    // running plugin manager, the list the permission gate itself uses.
    setSkillsEnvRegistrySource(() => envSkillRegistry(mcpManager.getPluginManager()));

    // Connect dashboard: session effort (SSOT 2026-10-23 T1) — the `%effort`
    // scope: this session only, read by the next turn's SDK call.
    setDashboardEffortHandler((sessionKey: string, effort: string) =>
      switchSessionEffort(sessionKey, effort, {
        getSession: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
        clamp: clampEffortToModel,
        menu: allowedEffortsFor,
        ownerDefaultModel: (ownerId) => (ownerId ? userSettingsStore.getUserDefaultModel(ownerId) : undefined),
        save: () => claudeHandler.saveSessions(),
        broadcast: () => broadcastSessionUpdate(),
      }),
    );

    // Connect dashboard: goal list on the work item (SSOT 2026-10-21 T3) —
    // add / delete-current (promotes the next goal) / delete-queued.
    // A goal added with files (the goal composer) puts them into the thread first, like a panel instruction's.
    setDashboardGoalHandler((sessionKey, action, actorUserId, opts) =>
      slackHandler.handleHostGoalAction(sessionKey, action, actorUserId, {
        // The panel composer's uploader: what Slack took is kept, so a retried add never posts a file twice (#488).
        uploadFiles: (channel, threadTs, files) => uploadSteerFiles(channel, threadTs, files),
        // Z 2026-11-27 — an admin in 관리자 모드: the added goal's opening turn runs without the owner's approval.
        ...(opts?.adminMode ? { adminMode: true } : {}),
      }),
    );

    // Connect dashboard: choice answer handler (dashboard button click → same path as Slack button)
    setDashboardChoiceAnswerHandler(async (sessionKey, choiceId, label, question, actorUserId, opts) => {
      try {
        await slackHandler.handleDashboardChoiceAnswer(sessionKey, choiceId, label, question, actorUserId, opts);
        logger.info('Dashboard: choice answered', { sessionKey, choiceId, label });
      } catch (error) {
        logger.error('Dashboard: choice answer failed', { sessionKey, choiceId, label, error });
        throw error; // Re-throw so the API endpoint returns the correct HTTP status
      }
    });

    // Connect dashboard: permission prompt answers (SSOT 2026-10-24) — the same
    // answer path as the Slack buttons, with the registry for "approve & disable rule".
    setDashboardPermissionAnswerHandler((args) =>
      answerPermissionPrompt({ ...args, sessions: claudeHandler.getSessionRegistry() }),
    );

    // Connect dashboard: multi-choice form answer handler
    setDashboardMultiChoiceAnswerHandler(
      async (
        sessionKey: string,
        selections: Record<string, { choiceId: string; label: string }>,
        actorUserId,
        opts,
      ) => {
        try {
          await slackHandler.handleDashboardMultiChoiceAnswer(sessionKey, selections, actorUserId, opts);
          logger.info('Dashboard: multi-choice answered', {
            sessionKey,
            selectionCount: Object.keys(selections).length,
          });
        } catch (error) {
          logger.error('Dashboard: multi-choice answer failed', { sessionKey, error });
          throw error;
        }
      },
    );

    // Connect dashboard: hero "Submit All Recommended" (group-only one-click)
    setDashboardSubmitRecommendedHandler(async (sessionKey: string, actorUserId, opts) => {
      try {
        await slackHandler.handleDashboardSubmitRecommended(sessionKey, actorUserId, opts);
        logger.info('Dashboard: submit-recommended completed', { sessionKey });
      } catch (error) {
        logger.error('Dashboard: submit-recommended failed', { sessionKey, error });
        throw error;
      }
    });

    // Connect dashboard: "New task" (SSOT 2026-10-23) — the composer's
    // context and the launch. A task is the user's own message on a fresh
    // thread in the chosen channel, so it runs through handleMessage like a
    // message typed in Slack (autogoal, autoskills, `$autoz` included).
    setDashboardNewTaskProvider(
      createNewTaskProvider({
        client: app.client,
        getUserName: (userId) => slackHandler.getSlackApi().getUserName(userId),
        handleMessage: (event, say) => slackHandler.handleMessage(event as any, say),
        getSessionKey: (channel, threadTs) => claudeHandler.getSessionKey(channel, threadTs),
        // A task that waits in its owner's task queue (the user task queue) was taken too: its card is on the board.
        hasSession: (sessionKey) =>
          !!claudeHandler.getSessionRegistry().getSessionByKey(sessionKey) ||
          !!getActiveUserTaskQueue()?.queue.waitingEntryFor(sessionKey),
        listUserSessions: (userId) => {
          const out: Array<{ channelId: string; lastActivity: number }> = [];
          for (const session of claudeHandler.getAllSessions().values()) {
            if (session.ownerId !== userId && session.currentInitiatorId !== userId) continue;
            if (!session.channelId) continue;
            const at = session.lastActivity ? new Date(session.lastActivity).getTime() : 0;
            out.push({ channelId: session.channelId, lastActivity: Number.isFinite(at) ? at : 0 });
          }
          return out;
        },
      }),
    );

    // Connect dashboard: real-time task updates
    // TodoManager fires with sessionId, but dashboard caches by sessionKey.
    // Resolve sessionId → sessionKey so WebSocket clients can match the update.
    // Every TodoWrite list is merged into the session's task ledger first, so
    // the update carries ledger ids, times and tool-call counts.
    slackHandler.getTodoManager().setOnUpdateCallback((sessionId, todos) => {
      let sessionKey = sessionId;
      let owner: ConversationSession | undefined;
      const allSessions = claudeHandler.getSessionRegistry().getAllSessions();
      for (const [key, session] of allSessions) {
        if (session.sessionId === sessionId) {
          sessionKey = key;
          owner = session;
          break;
        }
      }
      if (!owner) return;
      owner.taskLedger = applyTodoList(owner.taskLedger, todos, Date.now());
      const view = ledgerTasks(owner.taskLedger);
      broadcastTaskUpdate(sessionKey, view.current, view.earlier, view.outside);
    });

    // Connect dashboard: real-time conversation turn updates
    setOnTurnRecordedCallback(broadcastConversationUpdate);

    // Connect dashboard: work log (spec §3.3). The stream executor emits every
    // instruction / narration / tool step through `appendWorkLog`; each entry is
    // persisted and pushed to the owner's and admins' dashboards.
    // setStreamExecutorProviders merges, so this adds one field on top of the
    // set wired in src/slack/pipeline/stream-executor.ts. The intersection type
    // keeps it compiling whether or not StreamExecutorProviders declares
    // `appendWorkLog` yet (both declare the same WorkLogInput shape).
    // Fire-and-forget: the turn never waits on the disk; every failure is
    // already logged inside work-log.ts.
    setOnWorkLogAppendedCallback(broadcastWorkLog);
    // A recorded artifact reaches every dashboard and grows its card's face row.
    getArtifactStore().onRecorded(broadcastArtifactUpdate);
    // SSOT 2026-10-26 T2 — what each subagent spent (tokens + API-equivalent
    // cost), read from its own transcript. Refreshed on the session's agent
    // events and its subagents' tool entries (≤ 1 read / 10 s per running
    // agent); a turn end reads every agent not sealed yet and seals the ended
    // ones. Off the hot path: the card is pushed when a number changed.
    // 2026-10-29 T5 (live follow-up) — a call's live frame carries only the
    // output counted at its start; its final usage is in the transcript. The
    // tasks' credits are replaced with it: the main agent's calls here, at most
    // every 10 s while a turn runs and at its end; the subagents' calls as the
    // spend reader reads their transcripts (`onCalls`).
    const priceTranscriptCall = (model: string | undefined, c: TranscriptCall) =>
      calculateTokenCost(model, c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheCreateTokens);
    const spendReaderOptions: AgentSpendReaderOptions = {
      price: (model, t) =>
        calculateTokenCost(model, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.cacheCreateTokens),
      isPriced: hasModelPricing,
      onCalls: (holder, calls) => {
        const session = holder as ConversationSession;
        // A subagent's call is priced by its own model when the table knows it (live used the session's).
        return reconcileTaskCalls(session.taskLedger, calls, 's:', (c, credited) =>
          priceTranscriptCall(c.model && hasModelPricing(c.model) ? c.model : (credited ?? session.model), c),
        );
      },
    };
    const agentSpendReader = createAgentSpendReader(spendReaderOptions);
    const mainCallReader = createMainCallReader();
    // RN-8 (#1539) — a node card's transcripts are read from its node's proven mirror: one reader per node (their read
    // positions never mix), none while the card's session is not proven. Review R1 of #1627 (N6): each reader proves
    // every session id it reads on its own (`provenView`), reads no byte past what was proven, and drops what it read
    // when a copy started again. A main card's, as before.
    const mirrorSpendReaders = new Map<string, AgentSpendReader>();
    const mirrorCallReaders = new Map<string, MainCallReader>();
    const nodeOf = (session: ConversationSession) => (session.nodePlacement as { nodeId?: string } | undefined)?.nodeId;
    const spendReaderOf = async (session: ConversationSession): Promise<AgentSpendReader | undefined> => {
      const source = await transcriptSourceOfAsync(session);
      const nodeId = nodeOf(session);
      if (source.kind === 'main') return agentSpendReader;
      if (source.kind === 'unavailable' || !nodeId) return undefined;
      let reader = mirrorSpendReaders.get(nodeId);
      if (!reader) {
        reader = createAgentSpendReader({
          ...spendReaderOptions,
          configDir: source.configDir,
          view: (sid) => provenView(nodeId, sid),
        });
        mirrorSpendReaders.set(nodeId, reader);
      }
      return reader;
    };
    const callReaderOf = async (session: ConversationSession, sid: string): Promise<MainCallReader | undefined> => {
      const source = await transcriptSourceOfAsync(session, sid);
      const nodeId = nodeOf(session);
      if (source.kind === 'main') return mainCallReader;
      if (source.kind === 'unavailable' || !nodeId) return undefined;
      let reader = mirrorCallReaders.get(nodeId);
      if (!reader) {
        reader = createMainCallReader({ configDir: source.configDir, view: (id) => provenView(nodeId, id) });
        mirrorCallReaders.set(nodeId, reader);
      }
      return reader;
    };
    const reconciledAt = new Map<string, number>();
    const RECONCILED_KEPT = 1024;
    const reconcileTaskUsage = (
      sessionKey: string,
      session: ConversationSession,
      force: boolean,
      sid: string | undefined = session.sessionId,
    ) => {
      if (!sid || !session.taskLedger) return;
      const at = Date.now();
      if (!force && at - (reconciledAt.get(sessionKey) ?? 0) < 10_000) return;
      reconciledAt.delete(sessionKey);
      reconciledAt.set(sessionKey, at);
      while (reconciledAt.size > RECONCILED_KEPT) reconciledAt.delete(reconciledAt.keys().next().value as string);
      void callReaderOf(session, sid)
        .then((callReader) => callReader?.read(sid, { force }) ?? new Map<string, TranscriptCall>())
        .then((calls) => {
          // The ledger object may have been replaced meanwhile (a new list): its credits moved with it.
          const ledger = claudeHandler.getSessionRegistry().getSessionByKey(sessionKey)?.taskLedger;
          // The main agent's calls: re-priced at the model their live credit used (a /model since does not re-price them).
          if (
            reconcileTaskCalls(ledger, calls, 'm:', (c, credited) => priceTranscriptCall(credited ?? session.model, c))
          ) {
            scheduleLiveSessionUpdate(sessionKey);
          }
        })
        .catch((error) => {
          logger.debug('Task usage reconcile failed', {
            sessionKey,
            error: (error as Error)?.message ?? String(error),
          });
        });
    };
    const refreshAgentSpend = (sessionKey: string, session: ConversationSession, force: boolean) => {
      if (!session.agents?.agents.length) return;
      void spendReaderOf(session)
        .then((reader) => reader?.refresh(session, { force }) ?? false)
        .then((changed) => {
          if (changed) scheduleLiveSessionUpdate(sessionKey);
        })
        .catch(() => undefined);
    };
    // RN-8 — a node turn's transcripts are proven once its node sealed them, after its turn end was heard: read then.
    nodeCardConversations?.onSettled((nodeId, sessionId, complete) => {
      if (!complete) return;
      for (const [sessionKey, session] of claudeHandler.getAllSessions()) {
        const placement = session.nodePlacement as { nodeId?: string } | undefined;
        if (placement?.nodeId !== nodeId || session.sessionId !== sessionId) continue;
        refreshAgentSpend(sessionKey, session, true);
        reconcileTaskUsage(sessionKey, session, true);
      }
    });
    const appendSessionWorkLog = createSessionWorkLogAppender({
      getAllSessions: () => claudeHandler.getAllSessions(),
      scheduleLiveSessionUpdate,
      refreshAgentSpend,
    });

    // E4 ④a (.prd/19 D3) — the host the epic's tools call: registry reads, the plan writer,
    // a child's last final from its work log. Set here, not imported there (no cycle).
    // #854 — an epic and its children are Slack sessions: the epic's tools act through the Slack
    // path (a child is its own thread; an instruction is a message into it, queued while the child
    // works), bounded by the tree's limits.
    const epicRegistry = claudeHandler.getSessionRegistry();
    const slackKeyOf = (s: ConversationSession): string | undefined =>
      s.channelId ? epicRegistry.getSessionKey(s.channelId, s.threadTs) : undefined;
    const slackSessionBusy = (key: string): boolean =>
      slackHandler.getRequestCoordinator().isRequestActive(key) ||
      (slackHandler.getFollowupView(key)?.items ?? []).some((item: { state: string }) =>
        ['queued', 'steered', 'reserved', 'claimed', 'dispatched'].includes(item.state),
      );
    const epicTreeGate = createEpicTreeGate({
      getChildTasks: (parentTaskId) => epicRegistry.getChildTasks(parentTaskId),
      isRunning: (s) => {
        const key = slackKeyOf(s);
        return !!key && slackHandler.getRequestCoordinator().isRequestActive(key);
      },
      // D9 e — the tree's spend: the epic, its live children, and the closed ones from their latest archive.
      treeCostUsd: (epic) =>
        epicTreeCostUsd(epic, {
          live: (taskId) => epicRegistry.getSessionByTaskId(taskId),
          archived: (taskId) => archivedCostUsd(getArchiveStore().latestByTaskId(taskId)),
        }),
      costLimitUsd: (ownerId) => userSettingsStore.getUserEpicCostLimitUsd(ownerId),
    });
    const sendAsOwner = (key: string, text: string, opts: { onAccepted: () => void; label: string; hostTurn?: true }) =>
      injectDashboardMessage(key, text, undefined, [], undefined, undefined, {
        onAccepted: opts.onAccepted,
        verbatim: true,
        // An epic's wake is soma-work's word, not the owner's: it answers no question the epic asked
        // (review #872 astra). Its word to a child is the owner's, delegated: it answers the child's.
        ...(opts.hostTurn ? { hostTurn: true as const } : {}),
        echoLabel: opts.label,
      });
    setEpicHost(
      createSlackEpicHost({
        getSessionByTaskId: (taskId) => epicRegistry.getSessionByTaskId(taskId),
        getChildTasks: (parentTaskId) => epicRegistry.getChildTasks(parentTaskId),
        // #1020 — the epic finds its owner's tasks and adopts one as a child (it keeps running; nothing is sent).
        getAllSessions: () => epicRegistry.getAllSessions(),
        adoptEpicChild: (epicTaskId, childTaskId, planNodeId) =>
          epicRegistry.adoptEpicChild(epicTaskId, childTaskId, planNodeId),
        timezone: getReportTimezone(),
        setEpicPlan: (taskId, input, by) => epicRegistry.setEpicPlan(taskId, input, by),
        reserveEpicChild: (epicTaskId, planNodeId) => epicRegistry.reserveEpicChild(epicTaskId, planNodeId),
        unreserveEpicChild: (epicTaskId, childId) => epicRegistry.unreserveEpicChild(epicTaskId, childId),
        keyOf: slackKeyOf,
        postMessage: async (channel, text, blocks, threadTs) => {
          const posted = await app.client.chat.postMessage({
            channel,
            text,
            blocks: blocks as any,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          });
          return { ts: posted.ts as string | undefined };
        },
        getSessionTheme: (userId) => userSettingsStore.getUserSessionTheme(userId),
        handleMessage: (event) =>
          slackHandler.handleMessage(event as any, async (args: any) => {
            const result = await app.client.chat.postMessage({
              channel: String(event.channel),
              text: (typeof args === 'string' ? args : args?.text) || ' ',
              thread_ts: (typeof args === 'string' ? undefined : args?.thread_ts) || String(event.thread_ts),
              blocks: typeof args === 'string' ? undefined : args?.blocks,
            });
            return { ts: result.ts as string | undefined };
          }),
        onTurnAccepted: (channel, ts, accepted) => slackHandler.onTurnAccepted(channel, ts, accepted),
        sendToThread: sendAsOwner,
        isRunning: (key) => slackHandler.getRequestCoordinator().isRequestActive(key),
        readWorkLog,
        gate: epicTreeGate,
        ensureDirectory: ensureChildFolder,
        logger: new Logger('EpicHost'),
      }),
    );
    // #854 — a Slack epic wakes when it is idle and its children's ends wait: after its own chain
    // settles, right after an event, and at boot (below). The wake is a message into its thread.
    const slackEpicWaker = createSlackEpicWaker({
      getSession: (key) => epicRegistry.getSessionByKey(key),
      isBusy: slackSessionBusy,
      gate: epicTreeGate,
      consume: (key, ids, by) => epicRegistry.consumeEpicWake(key, ids, by),
      release: (key, by) => epicRegistry.releaseEpicWake(key, by),
      settle: (key, keep) => epicRegistry.settleEpicWakes(key, keep),
      send: sendAsOwner,
      logger: new Logger('SlackEpicWaker'),
    });
    // #854 — a chain settled: a child reports its end to its epic; an epic may wake.
    slackHandler.setChainSettledListener((key, outcome) => {
      const session = epicRegistry.getSessionByKey(key);
      if (!session) return;
      if (session.parentTaskId) {
        const end = chainEndOf(outcome);
        if (end) {
          try {
            // 재개 대기 (2026-12-01): a child's turn the boot held after an unclean exit tells its epic it stopped,
            // without waking it — a wake would start the epic's turn with no person. The epic is held with it: the
            // event stays pending until a person writes in the epic's thread. Only the end the boot itself reports
            // (`isHeldChildCutEnd`): a later stop of a resumed child (a graceful deploy) is an ordinary end.
            const hold = slackHandler.isHeldChildCutEnd(key, end);
            epicRegistry.recordSessionChainEnd(key, end, hold ? { hold: true } : {});
          } catch (error) {
            logger.warn('Epic child: its chain end could not be recorded on its epic', {
              sessionKey: key,
              error: (error as Error)?.message ?? String(error),
            });
          }
        }
      }
      // Its chain ended: the wakes it ran are done (a restart before this delivers them again; one still
      // being sent is kept), then it may wake again.
      if (session.kind === 'epic') slackEpicWaker.chainEnded(key);
    });
    // E4 ⑥ (.prd/19 D7) — an event on an epic: it wakes when it is idle (the Slack waker; also
    // after its own chain settles, above, and at boot, below). Never the cron path.
    claudeHandler.getSessionRegistry().setEpicEventListener((key) => slackEpicWaker.wake(key));
    // #767 — an instruction sent into someone else's work thread waits for the
    // thread owner's approval: one store for every entry (a Slack reply, a
    // dashboard instruction, a drained queue item), the owner asked by DM and on
    // the dashboard card, answered on either. An approved Slack message re-enters
    // the normal entry carrying the request id the gate re-checks.
    const approvalSlackApi = slackHandler.getSlackApi();
    const instructionApprovals = new InstructionApprovals({
      storeFile: path.join(DATA_DIR, 'instruction-approvals.json'),
      getSession: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
      saveSessions: () => claudeHandler.saveSessions(),
      isTrusted: (ownerId, userId) => userSettingsStore.isUserTrustedInstructor(ownerId, userId),
      trust: (ownerId, entry) => userSettingsStore.addUserTrustedInstructor(ownerId, entry),
      postOwnerDm: async (ownerId, message) => {
        const dm = await approvalSlackApi.openDmChannel(ownerId);
        const posted = await approvalSlackApi.postMessage(dm, message.text, { blocks: message.blocks });
        return posted?.ts ? { channel: posted.channel || dm, ts: posted.ts } : undefined;
      },
      updateDm: (ref, message) => approvalSlackApi.updateMessage(ref.channel, ref.ts, message.text, message.blocks),
      postThreadNotice: (target, text) =>
        approvalSlackApi.postSystemMessage(target.channel, text, { threadTs: target.threadTs }),
      react: (target, name, remove) =>
        remove
          ? approvalSlackApi.removeReaction(target.channel, target.ts, name)
          : approvalSlackApi.addReaction(target.channel, target.ts, name),
      release: async (request, held) => {
        const route = (held.event.routeContext as Record<string, unknown> | undefined) ?? {};
        const event: Record<string, unknown> = {
          ...held.event,
          routeContext: { ...route, instructionApprovalId: request.requestId },
        };
        const channel = String(event.channel ?? '');
        const threadTs = typeof event.thread_ts === 'string' ? event.thread_ts : undefined;
        // Bolt's `say` for a message that has no live Slack event any more — the goal injector's shape.
        const say = async (args: any) => {
          const result = await app.client.chat.postMessage({
            channel,
            text: (typeof args === 'string' ? args : args?.text) || ' ',
            thread_ts: (typeof args === 'string' ? undefined : args?.thread_ts) || threadTs,
            blocks: typeof args === 'string' ? undefined : args?.blocks,
            attachments: typeof args === 'string' ? undefined : args?.attachments,
          });
          return { ts: result.ts as string | undefined };
        };
        // Not awaited to its end: the turn runs on; a later held message queues behind it.
        void slackHandler
          .handleMessage(event as any, say)
          .catch((error) =>
            logger.error('Approved instruction failed to run', { requestId: request.requestId, error }),
          );
      },
      broadcast: () => broadcastSessionUpdate(),
      links: (request) => ({
        ...(request.channel && request.threadTs
          ? { threadUrl: buildThreadPermalink(request.channel, request.threadTs) ?? undefined }
          : {}),
        dashboardUrl: getDashboardSessionUrl(request.ownerId, request.sessionKey) ?? undefined,
      }),
    });
    setInstructionApprovals(instructionApprovals);
    slackHandler.setInstructionApprovals(instructionApprovals);
    setDashboardInstructionApprovals(instructionApprovals);
    // Plan mode (SSOT 2026-11-02; every session since #853) — the `plan` tool saves through the
    // registry by session key; a Slack thread hears that a plan waits. The dashboard's 시작 / 취소
    // decide the revision the user saw (시작 starts the work with the plan).
    /** #853 — a Slack session's thread: a plan is waiting for its owner (the card link). Never throws. */
    const notifyPlanWaiting = (sessionKey: string, revision: number): void => {
      const session = claudeHandler.getSessionRegistry().getSessionByKey(sessionKey);
      if (!session || !session.channelId || !session.threadTs) return;
      const url = session.ownerId ? getDashboardSessionUrl(session.ownerId, sessionKey) : undefined;
      const text = `${PLAN_WAITING_NOTE} (v${revision})${url ? ` <${url}|${PLAN_WAITING_LINK}>` : ''}`;
      void slackHandler
        .getSlackApi()
        .postSystemMessage(session.channelId, text, { threadTs: session.threadTs })
        .catch((error: unknown) => logger.warn('Plan waiting note not posted', { sessionKey, error }));
    };
    setPlanHost({
      submitPlan: (sessionKey, input) => {
        const gate = claudeHandler.getSessionRegistry().submitSessionPlan(sessionKey, input);
        notifyPlanWaiting(sessionKey, gate.revision);
        return gate;
      },
    });
    /**
     * 2026-11-03 — 시작 on a plan opens a goal for it: the session's goal loop continues the work
     * until the plan is done, and resumes it after a restart. Opened as the user who
     * pressed 시작, with their continuation cap; the undo puts the goal state back when the start does not happen.
     */
    const openPlanGoal = (session: ConversationSession, plan: TaskPlanDoc, actorUserId: string): (() => void) => {
      const registry = claudeHandler.getSessionRegistry();
      const before = snapshotGoalState(session);
      const opened = enqueueOrActivateGoal(
        session,
        planGoalObjective(plan),
        actorUserId,
        userSettingsStore.getUserGoalMaxContinuations(actorUserId),
      );
      // A goal already in flight keeps the session: the plan's goal waits behind it (trinity R4, grok P2).
      if (!opened.activated) {
        logger.info('Plan goal queued behind the goal in flight', { position: opened.position });
      }
      registry.saveSessions();
      return () => {
        restoreGoalState(session, before);
        registry.saveSessions();
      };
    };
    // #853 — a Slack session's plan: 시작 sends it into the thread as the decider's instruction (the Slack path).
    const slackPlanDecider = createSlackPlanDecider({
      getSession: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
      setPlanGate: (key, gate) => claudeHandler.getSessionRegistry().setSessionPlanGate(key, gate),
      // Taken (its turn runs, or it waits in the queue behind a running one) — not the whole run:
      // a turn that fails after it started is the work's failure, not a start that did not happen.
      sendPlan: (key, text, actorUserId, opts) =>
        new Promise<boolean>((resolve) => {
          injectDashboardMessage(key, text, undefined, [], actorUserId, undefined, {
            onAccepted: () => resolve(true),
            verbatim: true,
            ...(opts?.adminMode ? { adminMode: true as const } : {}),
          }).then(
            () => resolve(false),
            (error) => {
              logger.warn('Plan start: the plan could not be sent into the thread', {
                sessionKey: key,
                error: (error as Error)?.message ?? String(error),
              });
              resolve(false);
            },
          );
        }),
      mayDecide: (sessionKey, session, actorUserId, opts) =>
        instructionApprovals.allows({ sessionKey, session, senderId: actorUserId, adminMode: opts?.adminMode }),
      // 2026-11-03 — 시작 opens the plan's goal: the thread's goal loop drives it to the plan's end.
      openGoal: openPlanGoal,
      logger: new Logger('SlackPlanDecider'),
    });
    setDashboardTaskPlanHandler((request) => slackPlanDecider(request));
    // 사용자 할 일 (instruct_user): an answer reaches the agent as the actor's message in the thread — verbatim, its own
    // turn or queued behind a running one — and counts as delivered only once taken (onAccepted). The Slack card's
    // buttons and the dashboard's use this same notifier, so "taken" means the same on both.
    setUserActionNotifier(
      notifierFromInjection((key, text, actor, onAccepted, opts) =>
        injectDashboardMessage(key, text, undefined, [], actor || undefined, undefined, {
          onAccepted,
          verbatim: true,
          echoLabel: `🙋 *<@${actor}>* 사용자 작업 응답`,
          ...(opts?.adminMode ? { adminMode: true as const } : {}),
        }),
      ),
    );
    const userActionSlackApi = slackHandler.getSlackApi();
    setDashboardUserActionHandler(async ({ sessionKey, id, status, actorUserId, adminMode }) => {
      const r = await answerUserAction({
        sessionKey,
        id,
        status,
        actor: actorUserId,
        at: Date.now(),
        ...(adminMode ? { adminMode: true } : {}),
        deps: {
          slackApi: userActionSlackApi,
          persistAndBroadcast: (key) => claudeHandler.getSessionRegistry().persistAndBroadcast(key),
          getSession: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
          mayAnswer: (key, session, actor, opts) =>
            instructionApprovals.allows({ sessionKey: key, session, senderId: actor, adminMode: opts?.adminMode }),
          notify: (key, _session, text, actor, opts) =>
            getUserActionNotifier()?.(key, text, actor, opts) ?? Promise.resolve(false),
        },
      });
      if (r.ok) return { status: 200, body: { ok: true, status: r.action.status } };
      const statusOf: Record<AnswerUserActionCode, number> = {
        gone: 404,
        forbidden: 403,
        'already-resolved': 409,
        'in-flight': 409,
        'not-delivered': 502,
      };
      const code = statusOf[r.code];
      return { status: code, body: { ok: false, error: r.code } };
    });
    // E4 ⑨b (.prd/19 D12) — the new-task composer offers an epic only to an owner who turned them on.
    setDashboardEpicTasks((userId) => userSettingsStore.getUserEpicTasks(userId));
    const workLogProviders: StreamExecutorProviders & {
      appendWorkLog: (conversationId: string, entry: WorkLogInput) => void;
      recordAgentEvent: (sessionKey: string, event: AgentTreeEvent) => void;
      notifyLiveUsage: (sessionKey: string, call?: LiveUsageCall) => void;
      priceLiveUsage: (
        model: string | undefined,
        t: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number },
      ) => number;
    } = {
      // SSOT 2026-11-02 T7 — an Executive Summary landed: the whole document goes in the dashboard's
      // chat (지시와 답변), and the card is pushed — the session now holds its TL;DR (esTldr).
      recordExecutiveSummary: (sessionKey: string, conversationId: string | undefined, text: string) => {
        if (conversationId) {
          recordExecutiveSummaryTurn(
            conversationId,
            composeExecutiveSummaryMarkdown(text),
            parseExecutiveSummary(text).tldr,
          );
        }
        scheduleLiveSessionUpdate(sessionKey);
        // #829 — the summary may have moved the card between DONE and NEEDS YOU (its ⚠️ follow-up): a card
        // patch keeps the card in its column, so the board is pushed too.
        broadcastSessionUpdate();
      },
      // SSOT 2026-10-22 T1/T2 — a running turn made another API call: push the
      // card (≤ 1/s per session) so its token / cost totals grow live.
      // 2026-10-29 T5: the call also counts on the tasks in progress — tokens
      // and its API-equivalent cost (priced like the live totals), main agent
      // and subagents alike (a subagent works for the main task that spawned it).
      notifyLiveUsage: (sessionKey: string, call?: LiveUsageCall) => {
        if (call) {
          const session = claudeHandler.getSessionRegistry().getSessionByKey(sessionKey);
          if (session) {
            // Work before the first TodoWrite is held too (review R1: it was dropped).
            session.taskLedger = session.taskLedger ?? emptyTaskLedger(Date.now());
            const key = call.messageId ? `${call.sidechain ? 's:' : 'm:'}${call.messageId}` : undefined;
            const cost = calculateTokenCost(
              session.model,
              call.inputTokens,
              call.outputTokens,
              call.cacheReadTokens,
              call.cacheCreateTokens,
            );
            creditTaskUsage(session.taskLedger, key, call, Number.isFinite(cost) ? cost : 0, session.model);
            // The calls before this one have their final usage in the transcript by now.
            reconcileTaskUsage(sessionKey, session, false);
          }
        }
        scheduleLiveSessionUpdate(sessionKey);
      },
      priceLiveUsage: (model, t) =>
        calculateTokenCost(model, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.cacheCreateTokens),
      // The pipeline (agent stamp, card push, artifact capture, append); the
      // recording stays best-effort: the promise is swallowed.
      appendWorkLog: (conversationId: string, entry: WorkLogInput) => {
        appendSessionWorkLog(conversationId, entry).catch(() => {});
      },
      // Spec 12 — the session's agent tree: fold the event into its registry
      // and push the card when something changed (throttled, ≤ 1/s per session).
      recordAgentEvent: (sessionKey: string, event: AgentTreeEvent) => {
        const session = claudeHandler.getSessionRegistry().getSessionByKey(sessionKey);
        if (!session) return;
        if (applyAgentEvent(session, event)) scheduleLiveSessionUpdate(sessionKey);
        refreshAgentSpend(sessionKey, session, event.kind === 'turn_end');
        // A turn's last call: its transcript line is written as the turn ends — read it just after.
        // The SDK session is taken now: a /new in the next 1.5 s must not point the read at the new transcript (review).
        if (event.kind === 'turn_end') {
          const sid = session.sessionId;
          setTimeout(() => reconcileTaskUsage(sessionKey, session, true, sid), 1500).unref?.();
        }
      },
    };
    // #832 — GitHub is the receipt for a write the parser proposes: only a confirmed one reaches the card and metrics.
    workLogProviders.confirmGithubEffects = createGithubReceiptChecker({ fetchObject: fetchGitHubReceiptObject });
    setStreamExecutorProviders(workLogProviders);
    // RN-7 (#1538) — a node card's folder read on its node (its code changes, PR heads, files, artifacts): set below
    // only with both remote-node switches on; until then (and with one off) a node card is not read at all.
    type NodeCardSource = NodeCheckouts &
      NodeCardCollect & {
        readFile(rel: string): Promise<Buffer>;
        artifactBytes(filePath: string): Promise<Buffer | null>;
      };
    let nodeCardReads: ((card: { ownerId?: string; nodePlacement?: unknown }) => NodeCardSource) | undefined;
    // #833 (epic #831) — turn end: the PRs GitHub says the session's own branches have go on its card, however they
    // were made (REST, the web UI). Recorded by key (Slack sessions and tasks alike), then the card is pushed.
    const reconcileSessionPrs = createSessionPrReconciler({
      findCheckouts: findGitCheckouts,
      fetchPulls: fetchGitHubPullsForHead,
      containsCommit: gitContainsCommit,
      // RN-7 — a node card's work branches and head commits, from its node.
      nodeCheckouts: (session) => nodeCardReads?.(session),
      // Asked only when a new PR would become current: does another session check the same branch out? Read with the
      // same directories the session's own scan uses; a scan that could not read them all counts as shared.
      // RN-7 (review R1 of #1611, F5 · R2, G1) — the other node cards are asked through their nodes (one at a time per
      // node), else judged by what is last known of them; never their folders scanned here.
      checkedOutElsewhere: checkedOutElsewhereWith({
        others: (sessionKey) =>
          [...claudeHandler.getSessionRegistry().getAllSessions()]
            .filter(([key, other]) => key !== sessionKey && !other.terminated)
            .map(([, other]) => other),
        scan: (dirs, max, stop) => scanGitCheckouts(dirs, max, stop),
        nodeCheckouts: (session) => nodeCardReads?.(session),
        // Review R2 of #1611 (G1): a node that cannot answer — its card's stored change document says what it had.
        lastKnown: (session) => {
          const conversationId = (session as { conversationId?: unknown }).conversationId;
          if (typeof conversationId !== 'string') return undefined;
          return getCodeChangesStore()
            .read(conversationId)
            ?.checkouts.map((c) => ({ repo: c.repo, ...(c.branch ? { branch: c.branch } : {}) }));
        },
      }),
      noteLinks: (sessionKey, links, mode) =>
        claudeHandler.getSessionRegistry().noteSessionLinksByKey(sessionKey, links, mode),
      // .prd/29 — a PR under the issues its body closes, in the session's issue tree.
      noteTree: (sessionKey, entries) => claudeHandler.getSessionRegistry().noteIssueTree(sessionKey, entries),
      pushCard: (sessionKey) => scheduleLiveSessionUpdate(sessionKey),
      isCurrent: (sessionKey, session) => {
        const live = claudeHandler.getSessionRegistry().getAllSessions().get(sessionKey);
        return live === session && !live.terminated;
      },
      logger,
    });
    setStreamExecutorProviders({ reconcileSessionPrs });
    // .prd/26 (epic #1294) — turn end: the session's code changes (its checkouts' uncommitted and committed layers, its
    // own PRs) → DATA_DIR/code-changes, the summary on the session, the card pushed. The dashboard's 변경점 tab reads it.
    const codeChanges = createCodeChangesService({
      getSessionByKey: (key) => claudeHandler.getSessionRegistry().getSessionByKey(key),
      allSessions: () => claudeHandler.getSessionRegistry().getAllSessions().entries(),
      persist: (key) => claudeHandler.getSessionRegistry().persistAndBroadcast(key),
      pushCard: (key) => scheduleLiveSessionUpdate(key),
      // .prd/29 — the session's issue tree learns its PRs' relations and its GitHub issues' titles, states and parents.
      issueTree: {
        note: (key, entries) => claudeHandler.getSessionRegistry().noteIssueTree(key, entries),
        toCheck: (key) => claudeHandler.getSessionRegistry().issueTreeIssuesToCheck(key),
      },
      // .prd/26 §5 (#1297) — the code-change metrics: merges and commits the collect found new, once each.
      onResult: (key, session, result) =>
        emitCodeMetrics(
          result,
          { userId: session.ownerId ?? '', userName: session.ownerName || 'unknown', sessionKey: key },
          {
            emitter: getMetricsEmitter(),
            ...sessionMergeSink(claudeHandler.getSessionRegistry(), key, session),
            countingSince: getCodeChangesStore().countingSince(),
            logger,
          },
        ),
      logger,
      // RN-7 — a node card's checkouts, read on its node into the same document.
      nodeCard: (session) => nodeCardReads?.(session),
    });
    // After the turn's PR reconcile settles: a PR it finds goes in the PR layer, not the committed one (#1299 review).
    setStreamExecutorProviders({
      snapshotCodeChanges: (args) => {
        void reconcileSessionPrs.settled(args.sessionKey).then(() => codeChanges.snapshot(args));
      },
    });
    setCodeChangesRefresher((conversationId) => codeChanges.refresh(conversationId));
    // #1533 (R21) — the 변경점 routes know a node card: its checkouts are on its node (read there with both switches on
    // — RN-7 — else answered "노드 카드에서는 아직 지원 안 함"). Closed or archived, a node card stays one (review R2 of
    // #1553).
    const cardOfConversation = conversationCardFinder({
      sessions: () => claudeHandler.getSessionRegistry().getAllSessions().entries(),
      sessionKeyOf: (channelId, threadTs) => claudeHandler.getSessionRegistry().getSessionKey(channelId, threadTs),
      archiveOf: (sessionKey, conversationId) => getArchiveStore().latestOfConversation(sessionKey, conversationId),
    });
    setCodeChangesSessionOf(cardOfConversation);
    // RN-7 — a node card's upload is the node's file: its bytes from there, never this host's file at that path. In
    // place before the web server serves an artifact list (review R1 of #1611, F4): until the node reads are up (set
    // below, with both switches on) a node card's upload answers `later` — no bytes now, its backfill runs again later.
    if (isNodeDispatchOn()) {
      // Not up yet, or failed to start (review R2 of #1611, G3): `later` — nothing recorded, no backfill marked done.
      setArtifactSnapshotSource(
        nodeCardSnapshotSource({
          cardOf: async (conversationId) => {
            for (const [, s] of claudeHandler.getSessionRegistry().getAllSessions()) {
              if (s.conversationId === conversationId) return s;
            }
            const record = await getConversation(conversationId);
            return record ? cardOfConversation(conversationId, record) : undefined;
          },
          reads: () => nodeCardReads,
        }),
      );
    }
    // SSOT 2026-10-26 T2 — subagents that ended before this process started
    // fire no more events: read the loaded sessions' spend once, in the
    // background, so every card shows its subagents' spend after a restart.
    void backfillAgentSpend(
      claudeHandler.getAllSessions().entries(),
      // RN-8 — each session read where its transcripts are (a node card's: its node's proven mirror, or not at all).
      {
        refresh: async (holder, o) =>
          (await (await spendReaderOf(holder as ConversationSession))?.refresh(holder, o)) ?? false,
      },
      scheduleLiveSessionUpdate,
    );

    // Dashboard v2.1 — wire session title bridge so the recorder can
    // regenerate session summaryTitle without importing session-registry
    // (which would create a cycle with conversation/recorder).
    setSessionTitleBridge({
      getSnapshot: (conversationId) => {
        const registry = claudeHandler.getSessionRegistry();
        const sessions = registry.getAllSessions();
        let found: { key: string; session: any } | null = null;
        for (const [k, s] of sessions.entries()) {
          if (s.conversationId === conversationId) {
            found = { key: k, session: s };
            break;
          }
        }
        if (!found) return null;
        const { key, session } = found;
        const userMessages: string[] = Array.isArray(session.followUpInstructions)
          ? (session.followUpInstructions as Array<{ text: string }>).map((f) => f.text)
          : [];
        if (session.initialInstruction) {
          userMessages.unshift(session.initialInstruction);
        }
        const links = {
          issueTitle: session.links?.issue?.title,
          issueLabel: session.links?.issue?.label,
          prTitle: session.links?.pr?.title,
          prLabel: session.links?.pr?.label,
          prStatus: session.links?.pr?.status,
        };
        return {
          sessionKey: key,
          userMessages,
          lastAssistantTurnId: session.lastAssistantTurnId,
          summaryTitleLastUpdatedAtMs: session.summaryTitleLastUpdatedAtMs,
          links,
          tenantUserId: session.currentInitiatorId || session.ownerId || session.userId || undefined,
          mainModel: session.model || undefined,
        };
      },
      setLastAssistantTurnId: (conversationId, turnId) => {
        const registry = claudeHandler.getSessionRegistry();
        for (const session of registry.getAllSessions().values()) {
          if (session.conversationId === conversationId) {
            session.lastAssistantTurnId = turnId;
            break;
          }
        }
      },
      applyTitle: (sessionKey, title, turnId, _model) => {
        const registry = claudeHandler.getSessionRegistry();
        const session = registry.getSessionByKey(sessionKey);
        if (!session) return;
        session.summaryTitle = title;
        session.summaryTitleTurnId = turnId;
        session.summaryTitleLastUpdatedAtMs = Date.now();
        registry.saveSessions();
        // Scoped push — only the title changes, no need to re-send the full board.
        broadcastSummaryTitleChanged(sessionKey, title);
      },
    });

    // Connect summary generation: update session title on Slack thread header
    setOnSummaryGeneratedCallback((conversationId, _turn, summaryTitle) => {
      const registry = claudeHandler.getSessionRegistry();
      const result = applySummaryTitle(registry, conversationId, summaryTitle, {
        renderThread: (session) => slackHandler.requestThreadSurfaceRender(session),
        scheduleLiveUpdate: scheduleLiveSessionUpdate,
      });
      if (result.outcome === 'no-session') {
        logger.warn('Summary generated but no active session found', {
          conversationId,
          summaryTitle,
          totalActiveSessions: registry.getAllSessions().size,
        });
      } else if (result.outcome === 'kept') {
        // Guard: only overwrite title when it hasn't been deliberately set
        // (e.g. by dispatch or issue linking) — see canApplySummaryTitle.
        logger.debug('Skipping summary title — session already has a deliberate title', {
          conversationId,
          existingTitle: result.session.title,
          summaryTitle,
        });
      } else {
        logger.debug('Summary title applied to session', {
          conversationId,
          summaryTitle,
          sessionKey: result.sessionKey,
        });
      }
    });

    // Connect OAuth: email → Slack user lookup for dashboard login
    {
      const { userSettingsStore } = await import('./user-settings-store');
      setOAuthUserLookup((email: string) => matchSlackUsersByEmail(userSettingsStore.getAllUsers(), email));
      // Google logins that no `/z email` matches fall back to the Slack account email,
      // on a client of their own: a rate limit on the bot's client pauses all its calls.
      setOAuthDirectoryLookup(createSlackDirectoryLookup(config.slack.botToken));
    }

    // Start conversation viewer web server (includes dashboard)
    try {
      await startWebServer();
      timing('Conversation viewer web server started');
    } catch (error) {
      logger.warn('Failed to start conversation viewer (non-critical)', error);
    }

    // Phone (.prd/30-phone-calls-spec.md): one line per server-tools environment with a `phone` section. Every
    // change of a call reaches the dashboards that may see it (its card, live); none configured → nothing starts.
    getPhoneCallStore().onChange((record) => broadcastPhoneCallUpdate(summarizeCall(record)));
    // Not awaited: the lines open in the background, so a phone platform that is down never holds up the boot.
    try {
      phoneService = startPhoneService({
        notifyOwner: async (userId, text) => {
          const dm = await app.client.conversations.open({ users: userId });
          const channel = dm.channel?.id;
          if (channel) await app.client.chat.postMessage({ channel, text });
        },
        dashboardUrl: () => effectiveViewerUrl() || undefined,
      });
    } catch (error) {
      logger.warn('Phone service not started (non-critical)', error);
    }

    // E4 ⑥ (D7) — boot scan, with the dashboard up: an epic left with pending events wakes (not while the
    // boot holds sessions after an unclean exit across a host boot — `wakeEpicsAtBoot`).
    slackHandler.wakeEpicsAtBoot((key) => slackEpicWaker.wake(key));

    // Start the app
    await app.start();
    timing('Slack socket connected');

    // The socket is up: publish readiness for THIS instance. This is the only
    // call site, and it is deliberately on the far side of `app.start()` —
    // everything before this line is a process that exists, not a service that
    // works, and the PID lock already covers the former.
    //
    // `publishDaemonReadiness` cannot throw: a marker write that fails (a
    // symlinked `~/.local/share`, EROFS, ENOSPC) must not reach the outer
    // `catch`, whose handler is `process.exit(1)` — under the plist's
    // `KeepAlive` that would crashloop a bot that HAS connected. It also
    // publishes nothing for a source-tree run, where `DATA_DIR` is a directory
    // inside the operator's checkout.
    publishDaemonReadiness({ dataDir: DATA_DIR, warn: (message) => logger.warn(message) });

    // Wire AFTER app.start() so boot-time reconnects don't count against
    // the storm threshold. exit(1) → supervisor (launchd/systemd) recycles.
    startSlackSocketWatchdog({
      client: slackReceiver.client,
      // `app.start()` above only resolves after the socket's first
      // `connected`, which this post-start wiring can't observe. Seed the
      // flag so a healthy-but-quiet socket doesn't trip stale-inbound and
      // loop-restart the process every `stalenessMs`.
      initiallyConnected: true,
      reconnectStormThreshold: 5,
      stalenessMs: 5 * 60_000,
      checkIntervalMs: 30_000,
      onUnhealthy: (reason: SocketWatchdogUnhealthyReason, detail) => {
        logger.error('Slack socket watchdog tripped — exiting for supervisor restart', {
          reason,
          detail,
        });
        process.exit(1);
      },
    });

    // Start sub-agent instances after main bot (Trace: docs/current/plans/multi-agent/trace.md, S2)
    if (agentManager) {
      try {
        await agentManager.startAll();
        timing('Sub-agents started');
      } catch (error) {
        logger.error('AgentManager.startAll() failed (non-critical)', error);
      }
    }

    const versionInfoForLog = getVersionInfo();
    const versionTag = versionInfoForLog
      ? `v${versionInfoForLog.version} (${versionInfoForLog.commitHash?.slice(0, 7) || 'dev'})`
      : 'dev';
    logger.info(`⚡️ Claude Code Slack bot is running! [${versionTag}]`);

    // Start report scheduler (non-blocking, non-critical)
    try {
      const slackApiForReports = {
        async postMessage(channel: string, text: string, options?: { blocks?: any[]; threadTs?: string }) {
          const result = await app.client.chat.postMessage({
            channel,
            text,
            blocks: options?.blocks,
            thread_ts: options?.threadTs,
          });
          return { ts: result.ts, channel: result.channel };
        },
      };
      startReportScheduler(slackApiForReports);
      timing('Report scheduler initialized');
      // #835 (epic #831) — the daily task-card link leak report: bot PRs and issues against every card's links.
      const leakConfig = getLinkLeakReportConfig();
      if (isGitHubAppConfigured()) {
        const leakChannel = leakConfig.channelId;
        const leakPublisher = new ReportPublisher(slackApiForReports);
        startLinkLeakReport(
          {
            hour: leakConfig.hour,
            timezone: leakConfig.timezone,
            statePath: path.join(DATA_DIR, 'link-leak-report.json'),
            collectItems: async (sinceMs) => {
              const auth = getGitHubAppAuth();
              if (!auth) return undefined;
              const botLogin = leakConfig.botLogin ?? (await auth.getAppSlug());
              if (!botLogin) {
                logger.warn(
                  'Link leak report: the App bot login is unknown (GET /app failed; SOMA_LINK_LEAK_BOT_LOGIN unset)',
                );
                return undefined;
              }
              const token = await auth.getInstallationToken().catch((error) => {
                logger.warn('Link leak report: no installation token', { error: (error as Error)?.message });
                return undefined;
              });
              if (!token) return undefined;
              return fetchBotItems({ token, botLogin, sinceIso: new Date(sinceMs).toISOString() });
            },
            collectCards: () => {
              const live = [...claudeHandler.getSessionRegistry().getAllSessions()].map(([sessionKey, s]) => ({
                sessionKey,
                title: s.title,
                links: s.links,
                linkHistory: s.linkHistory,
              }));
              // Every archive snapshot of the last 3 days: a session archived twice keeps the links of both.
              const archived = getArchiveStore()
                .listRecent(3 * 24 * 60 * 60 * 1000)
                .map((a) => ({ sessionKey: a.sessionKey, links: a.links, linkHistory: a.linkHistory }));
              return [...live, ...archived];
            },
            collectCreators: async (sinceMs) => {
              const [from, to] = creatorDays(sinceMs, Date.now());
              return creatorsOf(await new MetricsEventStore().readRange(from, to), sinceMs);
            },
            publish: async (text, blocks) =>
              !!leakChannel && !!(await leakPublisher.publish(leakChannel, blocks, text)),
          },
          !!leakChannel,
        );
        timing('Link leak report initialized');
      }
    } catch (error) {
      logger.warn('Failed to start report scheduler (non-critical)', error);
    }

    // Token burn monitor: hourly, each provider's pace in plan-weighted account-equivalents; when one is forecast to
    // run out within the admin's threshold (3 h), an alert to the admin's channel with the top 3 sessions in its thread.
    try {
      startTokenBurnMonitor({
        client: app.client,
        dataDir: DATA_DIR,
        sessionUrl: (ownerId, sessionKey) => getDashboardSessionUrl(ownerId, sessionKey),
        session: (sessionKey) => claudeHandler.getSessionRegistry().getSessionByKey(sessionKey),
        settingsUrl: () => {
          const base = getViewerBaseUrl().replace(/\/+$/, '');
          return base ? `${base}/dashboard/settings#token-alert` : undefined;
        },
      });
      timing('Token burn monitor initialized');
    } catch (error) {
      logger.warn('Failed to start token burn monitor (non-critical)', error);
    }

    // A host turn in a session's thread (cron, #929 PR watch): a real say that posts to Slack — noopSay silently
    // discarded the model's output.
    const makeSay = (channel: string, threadTs?: string) => {
      return async (args: any) => {
        const text = typeof args === 'string' ? args : args?.text;
        const result = await app.client.chat.postMessage({
          channel,
          text: text || ' ',
          thread_ts: typeof args === 'string' ? threadTs : args?.thread_ts || threadTs,
          blocks: typeof args === 'string' ? undefined : args?.blocks,
          attachments: typeof args === 'string' ? undefined : args?.attachments,
        });
        return { ts: result.ts as string | undefined };
      };
    };

    const messageInjector = async (event: SyntheticMessageEvent) => {
      const say = makeSay(event.channel, event.thread_ts);
      await slackHandler.handleMessage(event as any, say);
    };

    // Start cron scheduler (non-blocking, non-critical)
    // Trace: docs/archive/features/cron-scheduler/spec.md §5.4 — Scheduler lifecycle
    let cronScheduler: CronScheduler | null = null;
    try {
      const cronStorage = new CronStorage(path.join(DATA_DIR, 'cron-jobs.json'));
      // The dashboard's CRON lane reads this instance's jobs + run history (SSOT 2026-10-23 T5).
      setDashboardCronSource({
        listJobs: () => cronStorage.getAll(),
        listHistory: () => cronStorage.getExecutionHistory(),
        // The cron drawer's 내용 보기 / 편집 (#1080) address a job by its id; the storage changes it by (owner, name).
        getJob: (id) => cronStorage.getAll().find((j) => j.id === id),
        updateJob: (id, patch) => {
          const job = cronStorage.getAll().find((j) => j.id === id);
          return job ? cronStorage.updateJob(job.owner, job.name, patch) : null;
        },
        // 지금 실행 fires through the scheduler started below (the Slack card's ▶ path), as the job's owner.
        runJob: (id, triggeredBy) => {
          const job = cronStorage.getAll().find((j) => j.id === id);
          if (!job || !cronScheduler) return null;
          return cronScheduler.runJobNow(job.owner, job.name, { triggeredBy });
        },
        deleteJob: (id) => {
          const job = cronStorage.getAll().find((j) => j.id === id);
          return job ? cronStorage.removeJob(job.owner, job.name) : false;
        },
      });

      const threadCreator = async (channel: string, text: string): Promise<string | undefined> => {
        const result = await app.client.chat.postMessage({ channel, text });
        return result.ts as string | undefined;
      };

      const dmSender = async (userId: string, text: string): Promise<void> => {
        // Open DM channel with user, then post message
        const dmResult = await app.client.conversations.open({ users: userId });
        const dmChannel = dmResult.channel?.id;
        if (!dmChannel) throw new Error(`Failed to open DM channel with ${userId}`);
        await app.client.chat.postMessage({ channel: dmChannel, text });
      };

      const threadReplier = async (channel: string, threadTs: string, text: string): Promise<void> => {
        await app.client.chat.postMessage({ channel, text, thread_ts: threadTs });
      };

      cronScheduler = new CronScheduler({
        storage: cronStorage,
        sessionRegistry: claudeHandler.getSessionRegistry(),
        messageInjector,
        threadCreator,
        dmSender,
        threadReplier,
      });
      cronScheduler.start();
      // Expose to the cron card's ▶ run-now action (real-fire path).
      setActiveCronScheduler(cronScheduler);
      timing('Cron scheduler initialized');
    } catch (error) {
      logger.warn('Failed to start cron scheduler (non-critical)', error);
    }

    // #928 (epic #935) — a session's PR keeps its card current after the turn: a merge or a close reaches the card and
    // the thread once (#644). Polls GitHub with ETags (a 304 is free); `SOMA_PR_WATCH=off` stops it.
    let sessionPrWatch: SessionPrWatch | null = null;
    let mailboxPoller: MailboxPoller | null = null;
    let prWatchDelivery: ReturnType<typeof createSettledDelivery> | undefined;
    if (config.github.prWatch) {
      const prWatchRegistry = claudeHandler.getSessionRegistry();
      // A host turn is injected only into a settled session — a synthetic turn that meets a held dispatch slot is
      // dropped, and onIdle fires before the slot is released (#929 review). Dashboard tasks have no thread: gone.
      const delivery = createSettledDelivery({
        // The per-user task queue: a CI or review message of another task of the owner's waits here — where a merged
        // PR or a closed session still drops it — until the owner has a free slot, which it reserves as it is sent.
        ...prWatchDeliveryPorts({
          getSession: (sessionKey) => prWatchRegistry.getSessionByKey(sessionKey) ?? undefined,
          isHostTurnFree: (channel, threadTs) => slackHandler.isHostTurnFree(channel, threadTs),
          inject: (event) => messageInjector(event),
        }),
        logger,
      });
      prWatchDelivery = delivery;
      sessionPrWatch = createSessionPrWatch({
        sessions: function* () {
          for (const [sessionKey, s] of prWatchRegistry.getAllSessions()) {
            const at = s.lastActivity instanceof Date ? s.lastActivity.getTime() : Date.parse(String(s.lastActivity));
            yield {
              sessionKey,
              terminated: s.terminated,
              ...(Number.isFinite(at) ? { lastActivityMs: at } : {}),
              pr: s.links?.pr ?? null,
            };
          }
        },
        fetchPull: fetchGitHubPullState,
        updateStatus: (sessionKey, url, status) => {
          const changed = prWatchRegistry.noteSessionLinksByKey(
            sessionKey,
            [{ url, type: 'pr', provider: 'github', status }],
            'update',
          );
          // .prd/26 §5 — a merge seen between turns: collect the session's changes again, so the merge's lines count.
          if (changed && status === 'merged') codeChanges.snapshot({ sessionKey });
          return changed;
        },
        pushCard: (sessionKey) => scheduleLiveSessionUpdate(sessionKey),
        notify: async (sessionKey, text) => {
          const s = prWatchRegistry.getSessionByKey(sessionKey);
          // A dashboard task has no Slack thread: its card is the notice.
          if (!s?.channelId) return;
          await app.client.chat.postMessage({ channel: s.channelId, thread_ts: s.threadTs, text });
        },
        // #929 — a finished CI reaches the session as a host turn: now when it is idle, else when it settles.
        fetchChecks: fetchGitHubCheckRuns,
        deliver: (sessionKey, text, done, current) => delivery.deliver(sessionKey, text, done, current),
        // #930 — reviews and comments on the PR reach the session too; never the bot's own (unknown login = off).
        fetchActivity: fetchGitHubPullActivity,
        botLogins: config.github.prWatchBots,
        ownLogin: async () => {
          const slug = await getGitHubAppAuth()?.getAppSlug();
          return slug ? `${slug}[bot]` : undefined;
        },
        store: createFilePrWatchStore(path.join(DATA_DIR, 'pr-watch.json'), (message, detail) =>
          logger.warn(message, detail),
        ),
        logger,
      });
      sessionPrWatch.start();
      timing('Session PR watch started');
    }

    // #1304 — a model's RUN_ENV_SKILL: the typed `$<env>:<skill>` path (SkillForceHandler, the command router's
    // dependencies) as the turn's user. Its outcome reaches the requesting session as a host turn, injected as that
    // requester once the session has settled (the PR watch's settled delivery); skipped when it is gone or asleep.
    const envWakeRegistry = claudeHandler.getSessionRegistry();
    const envSkillDelivery = createSettledDelivery({
      state: (sessionKey) =>
        envSkillWakeState(envWakeRegistry.getSessionByKey(sessionKey), (channel, threadTs) =>
          slackHandler.isHostTurnFree(channel, threadTs),
        ),
      inject: async (sessionKey, text, as) => {
        const s = envWakeRegistry.getSessionByKey(sessionKey);
        if (!s?.channelId) return;
        await messageInjector({
          user: as ?? s.ownerId,
          channel: s.channelId,
          thread_ts: s.threadTs,
          ts: `${Date.now() / 1000}`,
          text,
          synthetic: true,
          skipDispatch: true,
          // The host's own text, never a command: verbatim skips command routing, so a skill named in the wake is
          // not called again (live 2026-11-16 — the router ran the environment skill a second time). A host turn,
          // never the user's answer.
          routeContext: { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true },
        });
      },
      logger,
    });
    // agent-mailbox — this instance reads its own inbox and hands each new mail to a session (src/mailbox/poller.ts).
    // A cheap long poll to the local mailbox server; a model runs only when mail arrives. Absent `mailbox` = off.
    const mailboxParsed = parseMailboxConfig(appConfig.mailbox);
    if (mailboxParsed && !mailboxParsed.ok) logger.warn(`Ignoring config.json#"mailbox": ${mailboxParsed.error}`);
    // A DM takes host turns only for an admin owner (the DM gate) — the default DM and an explicit `D…` channel
    // alike; another owner needs a channel.
    const mailboxInDm =
      mailboxParsed?.ok && (!mailboxParsed.config.channel || mailboxParsed.config.channel.startsWith('D'));
    if (mailboxParsed?.ok && mailboxInDm && !isAdminUser(mailboxParsed.config.owner)) {
      logger.warn(
        'Ignoring config.json#"mailbox": the owner is not an admin, so mail needs a non-DM `mailbox.channel`',
      );
    } else if (mailboxParsed?.ok) {
      const mailboxRegistry = claudeHandler.getSessionRegistry();
      try {
        mailboxPoller = createMailboxPoller({
          config: mailboxParsed.config,
          dataDir: DATA_DIR,
          openThread: async (channel, text) => {
            const result = await app.client.chat.postMessage({ channel, text });
            return result.ts as string | undefined;
          },
          openDm: async (userId) => {
            const dm = await app.client.conversations.open({ users: userId });
            if (!dm.channel?.id) throw new Error(`could not open a DM with ${userId}`);
            return dm.channel.id;
          },
          notify: async (channel, threadTs, text) => {
            await app.client.chat.postMessage({ channel, thread_ts: threadTs, text });
          },
          sessionState: (channel, threadTs) =>
            envSkillWakeState(mailboxRegistry.getSession(channel, threadTs), (c, t) =>
              slackHandler.isHostTurnFree(c, t),
            ),
          sessionOwner: (channel, threadTs) => mailboxRegistry.getSession(channel, threadTs)?.ownerId,
          // Resolves when the host TOOK the turn (#966 — `handleMessage` returning is not running it: the dispatch may
          // not open, the fence may hold it, a gate may drop it), not when the turn ends. Only a taken turn acks the mail.
          inject: ({ user, channel, threadTs, text }) =>
            new Promise<boolean>((resolve) => {
              const ts = `${Date.now() / 1000}`;
              const unwatch = slackHandler.onTurnAccepted(channel, ts, () => resolve(true));
              messageInjector({
                user,
                channel,
                thread_ts: threadTs,
                ts,
                text: inertSkillRefs(text),
                synthetic: true,
                skipDispatch: true,
                // A mail body is another agent's words: never a command, never a skill call, never the user's answer.
                routeContext: { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true },
              })
                .catch((error) => logger.warn('Mail turn failed', { error: (error as Error)?.message }))
                .finally(() => {
                  unwatch();
                  resolve(false); // no-op once taken
                });
            }),
        });
        mailboxPoller.start();
        setMailboxRoutesSessionOwner((channel, threadTs) => mailboxRegistry.getSession(channel, threadTs)?.ownerId);
        timing('Mailbox poller started');
      } catch (error) {
        logger.warn('Mailbox poller not started', { error: (error as Error)?.message });
      }
    }
    // .prd/36 — the work queue's host side: wake the thread whose turn came (the same settled delivery, as the entry's
    // holder), give back a turn its thread stopped working on, and answer "does this thread wait on the host?".
    const workQueueDelivery = createSettledDelivery({
      state: (sessionKey) =>
        envSkillWakeState(envWakeRegistry.getSessionByKey(sessionKey), (channel, threadTs) =>
          slackHandler.isHostTurnFree(channel, threadTs),
        ),
      inject: async (sessionKey, text, as) => {
        const s = envWakeRegistry.getSessionByKey(sessionKey);
        if (!s?.channelId) return;
        await messageInjector({
          user: as ?? s.ownerId,
          channel: s.channelId,
          thread_ts: s.threadTs,
          ts: `${Date.now() / 1000}`,
          text,
          synthetic: true,
          skipDispatch: true,
          routeContext: { skipAutoBotThread: true, verbatimPrompt: true, hostTurn: true },
        });
      },
      logger,
    });
    // Without node:sqlite (Node < 22.5) there is no shared ledger: the host keeps no work queue and the tools say so.
    if (workQueueStoreAvailable()) {
      const workQueueHost = new WorkQueueHost({
        store: new WorkQueueStore(path.join(DATA_DIR, WORK_QUEUE_FILE)),
        probe: (holder) => {
          const s = envWakeRegistry.getSessionByKey(envWakeRegistry.getSessionKey(holder.channel, holder.threadTs));
          if (!s || s.terminated || s.state === 'SLEEPING') return { exists: false };
          return {
            exists: true,
            activity: s.activityState,
            // A hand-off that just ended restarts the idle clock: its result's wake is on the way.
            activityChangedAt: Math.max(
              Number(s.activityStateChangedAt) || 0,
              envHandoffRuns.lastEndedAt(holder.channel, holder.threadTs) ?? 0,
            ),
            handoffActive: envHandoffRuns.isRunning(holder.channel, holder.threadTs),
            // The error it is stopped on (its last turn's error, with when its auto-retry armed for this run
            // fires): the lane thread shows it.
            lastError: holderErrorOf(s),
          };
        },
        deliver: (holder, text, done, current) => {
          const key = envWakeRegistry.getSessionKey(holder.channel, holder.threadTs);
          // `false` = refused at once (the session is gone): the delivery never calls `done` then.
          void workQueueDelivery
            .deliver(key, text, done, current, holder.user)
            .then((queued) => {
              if (!queued) done('gone');
            })
            .catch(() => done('gone'));
        },
        post: (holder, text) =>
          slackHandler
            .getSlackApi()
            .postMessage(holder.channel, text, { threadTs: holder.threadTs })
            .catch(() => undefined),
        pinned: pinnedLanes,
        // a configured lane's deploy batches get one channel thread each (config.json#workQueueThreads).
        threads: new LaneThreads({
          config: readLaneThreadsFromConfigFile(CONFIG_FILE, (message) => logger.warn(message)),
          slack: {
            // Its own client with no retry of its own: a POST whose answer was lost is re-sent only after
            // `findOwn` did not find it (a client retry could post a second root or a second mention).
            post: slackLanePost(laneThreadPostClient(config.slack.botToken)),
            update: (channel, ts, text) =>
              slackHandler.getSlackApi().updateMessage(channel, ts, text, undefined, undefined, {
                unfurlLinks: false,
                unfurlMedia: false,
              }),
            permalink: (channel, ts) => slackHandler.getSlackApi().getPermalink(channel, ts),
            // Our own message holding the run's `[wq-… …]` mark, read page by page — after a lost answer or a crash.
            findOwn: slackFindOwn(slackHandler.getSlackApi().getClient()),
          },
          // A channel announcement with a group mention: the host's admins and its configured environment users
          // (`isAdminUser` covers both), plus the lane's `allow` list.
          mayAnnounce: (user) => isAdminUser(user),
          store: laneThreadFileStore(path.join(DATA_DIR, LANE_THREADS_FILE), (message) => logger.warn(message)),
        }),
      });
      setActiveWorkQueueHost(workQueueHost);
      workQueueHost.start();
    } else {
      logger.warn('Work queue off: this Node has no node:sqlite (needs >= 22.5)');
    }
    // The per-user task queue: a person runs as many tasks (threads) at once as their limit (1, an admin none, the
    // settings knob per person); a request over it waits in their queue and starts when a running task ends.
    try {
      const userTaskHost = createUserTaskQueueHost({
        dataDir: DATA_DIR,
        isAdmin: isAdminUser,
        runningTasksOf: (userId) => slackHandler.runningTasksOf(userId),
        isTaskRunning: (key) => slackHandler.isTaskRunning(key),
        isTurnBusy: (key) => slackHandler.isFollowupTurnBusy(key),
        sessionAlive: (key) => {
          const s = claudeHandler.getSessionRegistry().getSessionByKey(key);
          return !!s && !s.terminated;
        },
        handleMessage: (event, say) => slackHandler.handleMessage(event as any, say),
        makeSay,
        abort: (key) => slackHandler.getRequestCoordinator().abortSession(key, 'user-interrupted'),
        slackApi: slackHandler.getSlackApi(),
        onChange: () => broadcastSessionUpdate(),
        isShuttingDown: () => slackHandler.isShuttingDown(),
        // A DM or a private channel: its task is named in no other thread (the dashboard's #1315 rule).
        isPrivateChannel: (channel) => isPrivateTask(channel),
        // The same-work notice names the task that has a key (its session's title).
        titleOf: (channel, threadTs) => claudeHandler.getSessionRegistry().getSession(channel, threadTs)?.title,
      });
      slackHandler.setUserTaskQueue(userTaskHost.queue, () => userTaskHost.scheduleRelease());
      setActiveUserTaskQueue({
        queue: userTaskHost.queue,
        limits: userTaskHost.limits,
        release: (userId) => userTaskHost.release(userId),
      });
      registerUserTaskQueueActions(app, {
        queue: () => userTaskHost.queue,
        isAdmin: isAdminUser,
        slackApi: slackHandler.getSlackApi(),
      });
      userTaskHost.start();
      timing('User task queue started');
    } catch (error) {
      logger.error('User task queue not started — every request runs at once', {
        error: (error as Error)?.message ?? String(error),
      });
    }
    // #1538 (RN-7) — a node card's 변경점, PR links, file view and artifacts are read from its node over the control
    // connection, turn or no turn (`src/remote-node/node-reads.ts`). Off: no node reads, nothing changes (a node card's
    // 변경점 routes answer 409 as before, its PRs and checkouts are not looked for, its uploads read as before).
    if (isNodeDispatchOn()) {
      try {
        const { getRemoteNodeServices } = await import('./remote-node/services');
        const reads = await getRemoteNodeServices().nodeCardReads();
        if (!reads) throw new Error('the remote-node services have no node card reads');
        nodeCardReads = reads;
        setCodeChangesNodeFiles((card, rel) => reads(card).readFile(rel));
        // Review R2 of #1611 (G4): a node whose agent predates the reads is said unsupported to whoever sees the card.
        setCodeChangesNodeSupport((card) => {
          try {
            return reads(card).answersReads();
          } catch {
            return true;
          }
        });
        timing('Node card reads on (변경점, PR links, files and artifacts from the node)');
      } catch (error) {
        nodeCardReads = undefined;
        setCodeChangesNodeFiles(undefined);
        setCodeChangesNodeSupport(undefined);
        logger.error('Node card reads not started — a node card’s 변경점 say they are not supported yet', {
          error: (error as Error)?.message ?? String(error),
        });
      }
    }
    // #1537 (RN-6) — a node card's 프로세스 tab, its badge, pause and resume read its node through its live turn
    // (`src/remote-node/node-processes.ts`), never this host's monitor. Off: no node source, nothing changes.
    if (isNodeDispatchOn()) {
      try {
        const { getRemoteNodeServices } = await import('./remote-node/services');
        const nodeProcesses = await getRemoteNodeServices().nodeProcesses();
        if (!nodeProcesses) throw new Error('the remote-node services have no node process source');
        setDashboardNodeProcessSource(nodeProcesses);
        nodeProcesses.start();
      } catch (error) {
        setDashboardNodeProcessSource(null);
        logger.error('Node card processes not started — a node card’s process tab says it is not supported yet', {
          error: (error as Error)?.message ?? String(error),
        });
      }
    }
    // RN-10b (#1676) — a node card's turn whose connection to its node dropped: the card says 노드 재연결 중… while the
    // resume window runs, and the thread hears it once each way. Off: no listener, nothing changes.
    if (isNodeDispatchOn()) {
      const slackApi = slackHandler.getSlackApi();
      setNodeTurnLinkListener((sessionKey, event, windowMs) => {
        setDashboardNodeReconnecting(sessionKey, event === 'reconnecting');
        if (event === 'ended') return;
        const session = claudeHandler.getSessionRegistry().getSessionByKey(sessionKey);
        if (!session?.channelId) return;
        void slackApi
          .postSystemMessage(session.channelId, nodeTurnLinkText(event, windowMs), {
            threadTs: session.threadTs,
          })
          .catch((error: unknown) =>
            logger.warn('A node reconnect notice could not be posted', { error: (error as Error)?.name }),
          );
      });
    }
    // #1535 (RN-3) — the user's own placements, only with both remote-node switches on: 내 맥에서 실행, the default
    // run location, personal-node cards outside the task-queue limit (D5). Off: no planner, nothing changes.
    if (isNodeDispatchOn()) {
      try {
        const { getRemoteNodeServices } = await import('./remote-node/services');
        setUserNodeDirectory(getRemoteNodeServices().userNodes);
        // #1646 — a card placed on its owner's node carries the one repository its channel is mapped to; the channel
        // registry may not be read yet (then the card's first node turn binds it), and every binding is recorded first.
        const repoSource: PlacementRepoSource = {
          channelRepos: (channelId) => getChannel(channelId)?.repos,
          record: (binding) => getRemoteNodeServices().audit({ action: 'card.repo', ...binding }),
        };
        setPlacementRepoSource(repoSource);
        const slackApi = slackHandler.getSlackApi();
        slackHandler.setNodeRunPlanner(
          createNodeRunPlanner({
            directory: () => userNodeDirectory(),
            defaults: {
              get: (userId) => userSettingsStore.getUserDefaultRunNode(userId),
              set: (userId, nodeId) => userSettingsStore.setUserDefaultRunNode(userId, nodeId),
            },
            notify: (channel, threadTs, text) => {
              void slackApi
                .postSystemMessage(channel, text, { threadTs })
                .catch((error: unknown) =>
                  logger.warn('A node run notice could not be posted', { error: (error as Error)?.name }),
                );
            },
            save: () => claudeHandler.saveSessions(),
            repoSource,
          }),
        );
        timing('User node placement on (the node command, run-on-my-node, the default run location)');
      } catch (error) {
        setUserNodeDirectory(undefined);
        setPlacementRepoSource(undefined);
        logger.error('User node placement not started — every card runs on the main host', {
          error: (error as Error)?.message ?? String(error),
        });
      }
    }

    setStreamExecutorProviders({
      handOffEnvironmentSkill: createEnvSkillHandoffHost({
        handler: new SkillForceHandler(undefined, {
          claudeHandler,
          userSettingsStore,
          slackApi: slackHandler.getSlackApi(),
          mcpManager,
        }),
        slackApi: slackHandler.getSlackApi(),
        // The session that asked, captured when the request came in (not when the run ends): a session closed and
        // opened again meanwhile is not woken, and a delivery still waiting drops the message then.
        captureSession: (sessionKey) =>
          captureSessionIdentity((key) => envWakeRegistry.getSessionByKey(key), sessionKey),
        wake: ({ sessionKey, user, text, current }) =>
          envSkillDelivery.deliver(sessionKey, text, undefined, current, user),
      }),
    });

    // Goal auto-continuation loop — idle-settle driver.
    //
    // Spec (docs/goal-command/spec.md §Auto-Continuation Loop):
    //   1. user input → 2. model WORKS on the goal → 3. the work turn ENDS
    //      and the session settles to idle → 4. if a goal is active, fork a
    //      clean eval turn asking "is the goal complete? (y/n)" → 5. on
    //      "n", inject the goal back as the next turn (loop); on "y", stop.
    //
    // The driver fires from the session idle-after-drain hook, DEFERRED off
    // the turn's call stack so the just-finished turn has released its
    // request slot first. It acts ONLY when the session has genuinely
    // settled to idle with no in-flight request (`shouldRunGoalIdleDriver`),
    // so it can NEVER supersede a live work turn — the regression that made
    // a freshly-set goal spin on empty evals (PROJ-4695 incident: the old
    // per-turn-end trigger injected a continuation that aborted the model
    // mid-work, yielding empty output and a tight eval loop).
    try {
      const registry = claudeHandler.getSessionRegistry();
      const requestCoordinator = slackHandler.getRequestCoordinator();
      const goalSlackApi = slackHandler.getSlackApi();
      const postGoalNotice = (channel: string, threadTs: string | undefined, text: string): Promise<unknown> =>
        goalSlackApi.postSystemMessage(channel, text, { threadTs });

      // S3: DM the goal owner a "keep going?" decision when the
      // auto-continuation budget is exhausted (Continue/Cancel buttons).
      const postGoalOwnerDm = async (userId: string, text: string, blocks: unknown[]): Promise<unknown> => {
        const dmChannel = await goalSlackApi.openDmChannel(userId);
        return goalSlackApi.postMessage(dmChannel, text, { blocks: blocks as any[] });
      };

      // Synthetic-turn injector for goal continuations — same surface as
      // the cron-scheduler injection path (chat.postMessage say-builder →
      // slackHandler.handleMessage).
      const goalMessageInjector = async (event: SyntheticMessageEvent): Promise<void> => {
        const say = async (args: any) => {
          const text = typeof args === 'string' ? args : args?.text;
          const result = await app.client.chat.postMessage({
            channel: event.channel,
            text: text || ' ',
            thread_ts: typeof args === 'string' ? event.thread_ts : args?.thread_ts || event.thread_ts,
            blocks: typeof args === 'string' ? undefined : args?.blocks,
            attachments: typeof args === 'string' ? undefined : args?.attachments,
          });
          return { ts: result.ts as string | undefined };
        };
        await slackHandler.handleMessage(event as any, say);
      };

      // The goal loop is owned end-to-end by GoalLoopController: it
      // serializes per-session work, guards in-flight evals with an intent
      // epoch (M1), bounds each eval with a timeout (M3), and never
      // supersedes a live turn (M2). index.ts only constructs and wires it.
      const goalLoopController = new GoalLoopController({
        registry: {
          getSessionByKey: (key) => registry.getSessionByKey(key),
          saveSessions: () => registry.saveSessions(),
          // Loop steps happen while the session is idle — push each one so the
          // dashboard card leaves DONE while an eval runs or a retry waits.
          broadcastSessionUpdate: () => registry.broadcastSessionUpdate(),
          // A blocked eval locks the thread's live session, or its tombstone (#904).
          haltSafeguardByKey: (key, halt) => registry.haltSafeguardByKey(key, halt),
        },
        requestCoordinator: {
          isRequestActive: (key) => requestCoordinator.isRequestActive(key),
          abortSession: (key, reason) => requestCoordinator.abortSession(key, reason),
        },
        // .prd/39 D1 · D2 — the loop gate asks the turn occupancy; a drive held by a run's turn waits for its release.
        turnHeld: (key) => slackHandler.isTurnHeld(key),
        holdForTurn: (key, cause) => slackHandler.holdGoalDriverForTurn(key, cause),
        // The eval carries the session user's llmux key (`tenantUserId`), like the turns it judges.
        dispatcher: ({ systemPrompt, userPrompt, model, effort, abortController, cwd, tenantUserId }) =>
          claudeHandler.dispatchOneShot(userPrompt, systemPrompt, model, abortController, undefined, cwd, effort, {
            tenantUserId,
          }),
        injectContinuation: (event) => goalMessageInjector(event),
        postNotice: postGoalNotice,
        postOwnerDm: postGoalOwnerDm,
        // Same failure twice → ask the owner (thread form + dashboard card).
        askStallQuestion: (question) => slackHandler.askGoalStallQuestion(question),
        // #917 — a run that did not continue the work, with no run behind it: the follow-up may be asked now.
        // Deferred: this runs inside the loop's queue entry, which `isActing` still sees until it drains.
        onRunSettled: (sessionKey, { continued, queued }) => {
          if (!continued && !queued) setImmediate(() => void slackHandler.askFollowUpQuestion(sessionKey));
        },
        // .prd/36 D8 — the session waits on the host (its work-queue entry waits, or a hand-off it asked for runs):
        // a wait, not a stall; the host's wake or the hand-off's result turn drives the loop again.
        awaitingHostWork: (key) => {
          const s = registry.getSessionByKey(key);
          return waitsOnHost(s?.channelId, s?.threadTs);
        },
        // #788: while the host stops, no loop run starts and a landing verdict is dropped.
        isShuttingDown: () => slackHandler.isShuttingDown(),
        logger,
        // A session with no model (legacy): the sonnet aux tier of its owner's default model.
        fallbackModel: (ownerId) => auxModelFor('sonnet', { userId: ownerId }),
        // S9: optional cheaper eval tier. Unset → eval matches the work model.
        evalModelOverride: process.env.GOAL_EVAL_MODEL || undefined,
      });

      // Trigger from the turn-settled hook (TurnRunner.finish →
      // onAssistantTurnComplete), which fires AFTER the just-finished turn
      // released its request-coordinator slot. The controller owns all loop
      // state, serialization, and ordering (M4); the hook only forwards the
      // sessionKey and returns immediately.
      slackHandler.setGoalTurnSettledHandler((sessionKey: string, opts?: { cause?: 'turn' | 'kick' }) => {
        goalLoopController.onTurnSettled(sessionKey, opts);
      });
      // S1/S3: let goal action handlers (Delete-advance, owner-DM Continue)
      // kick the loop without holding a direct controller reference.
      // A kick: no turn ran, so an unchanged summary is not re-judged.
      setGoalLoopResumeHandler((sessionKey: string) => {
        // #917 — the owner let the goal act again: a follow-up question it left must not hold the session waiting.
        slackHandler.retractFollowUpQuestion(sessionKey);
        // #950 — and, like a person's message, re-arms the one automatic resume after a failed turn.
        slackHandler.rearmGoalErrorResume(sessionKey);
        goalLoopController.onTurnSettled(sessionKey, { cause: 'kick' });
      });
      slackHandler.setGoalLoopActingProbe((sessionKey) => goalLoopController.isActing(sessionKey));
      // SSOT 2026-10-21: the goal-list Delete button and the dashboard share
      // ONE host path for goal-list changes (opening turn through the fence).
      setHostGoalActionHandler((sessionKey, action, actorUserId) =>
        slackHandler.handleHostGoalAction(sessionKey, action, actorUserId),
      );
      // The cap decision ("Goal 계속 진행할까요?") is one request with two
      // surfaces — the owner's DM and the dashboard's approval card. An answer
      // or a retirement on either side rewrites the DM and pushes the board.
      setGoalCapDecisionSurfaces({
        updateDm: (ref, text) =>
          goalSlackApi.updateMessage(ref.channel, ref.ts, text, [{ type: 'section', text: { type: 'mrkdwn', text } }]),
        broadcast: () => registry.broadcastSessionUpdate(),
      });
      setGoalCapDecisionRetirer(retireGoalCapDecision);
      // #744 — context rollback from the dashboard (picker points + request / cancel).
      setDashboardRollbackHandler({
        points: (sessionKey, actorUserId) => slackHandler.getContextRollbackPoints(sessionKey, actorUserId),
        request: (sessionKey, body, actorUserId) => slackHandler.handleContextRollback(sessionKey, body, actorUserId),
      });
      setDashboardGoalDecisionHandler((sessionKey, answer, actorUserId, opts) =>
        answerGoalCapDecision({
          session: registry.getSessionByKey(sessionKey),
          sessionKey,
          goalId: answer.goalId,
          decisionId: answer.decisionId,
          actor: actorUserId,
          decision: answer.decision,
          surface: 'dashboard',
          save: () => registry.saveSessionsOrThrow(),
          ...(opts?.adminMode ? { adminMode: true } : {}),
        }),
      );
      // DM rewrites the previous process could not deliver.
      flushGoalCapDmSync((decisionId) =>
        [...registry.getAllSessions().values()].some((s) => capAskOf(s.goal)?.roundId === decisionId),
      );
      timing('Goal turn-settled driver installed');
    } catch (error) {
      logger.warn('Failed to install goal turn-settled driver (non-critical)', error);
    }

    // Notify users whose sessions were interrupted by crash, then the goal, retry and follow-up passes
    // (non-blocking). After a host boot the reboot is settled only once those passes ran (src/slack/boot-recovery.ts).
    void runBootRecovery(slackHandler, {
      hostRebooted,
      settleRebootRecovery: () => settleHostBootRecovery(DATA_DIR),
      confirmSessionsSaved: () => claudeHandler.saveSessionsOrThrow(),
      timing,
      logger,
    });

    // Scan channels the bot is a member of (non-blocking)
    scanChannels(app.client)
      .then((count) => {
        timing(`Channel scan complete (${count} channels)`);
      })
      .catch((error) => {
        logger.warn('Channel scan failed (non-critical)', error);
      });

    // Send release notification to configured channel
    try {
      await notifyRelease(app.client);
      timing('Release notification sent');
    } catch (error) {
      logger.warn('Failed to send release notification (non-critical)', error);
    }

    try {
      const startupNotified = await notifyStartup(app.client, {
        loadedSessions,
        mcpNames: mcpConfig ? Object.keys(mcpConfig.mcpServers) : [],
        versionInfo: getVersionInfo(),
      });
      if (startupNotified) {
        timing('Startup notification sent');
      }
    } catch (err) {
      logger.error('Failed to send startup notification', err);
    }

    // Handle graceful shutdown
    let isShuttingDown = false;
    const cleanup = async () => {
      if (isShuttingDown) return;
      isShuttingDown = true;
      // First of all, synchronously: the graceful stop's stamps, saved (2026-12-01). On a loaded host the
      // supervisor's SIGKILL (4 s after SIGTERM) came before this handler reached `notifyShutdown`; a stop with no
      // stamp on disk reads as an unclean end on the next boot. Withdrawn below if the shutdown does not go through.
      slackHandler.stampShutdownAndSave();

      logger.info('Shutting down gracefully...');

      // Stop accepting work and abort every active Agent SDK query before
      // notifying/saving sessions. The SDK child registry below then owns the
      // bounded TERM→KILL drain before process.exit.
      //
      // U8: `clearAll()` is fail-closed — it asks the host to record the stop
      // (durable follow-up-queue freeze) BEFORE aborting, and throws when that
      // write refuses, leaving that session's query LIVE and its controller
      // registered. Two outcomes, and the second one must NOT fall through:
      // continuing would reach the child drain / crash-handler `killAllSync`
      // and SIGKILL a query the queue still believes is running — the exact
      // silent damage the freeze seam exists to prevent. So a refusal stops
      // the attempt here, before anything is torn down, and re-arms the guard
      // so a later SIGTERM can retry once the queue store recovers. Staying up
      // and saying why beats a half-shutdown that kills live work.
      try {
        // Idle sessions — queued items, nobody running — have no controller,
        // so `clearAll()` never visits them and their `beforeAbort` observer
        // never fires. `prepareFollowupShutdown()` walks those through the same
        // single freeze owner and closes admission so nothing new is parked
        // into a queue we are freezing. It throws on a store failure, which is
        // why it belongs INSIDE this try, immediately before the sweep.
        // No new mail turn may start once intake closes: the poller stops first (a turn it starts after this would
        // meet the closed intake, and its mail would be lost).
        void mailboxPoller?.stop();
        slackHandler.prepareFollowupShutdown();
        slackHandler.getRequestCoordinator().clearAll();
      } catch (error) {
        // `prepare` may have SUCCEEDED and `clearAll` refused afterwards, in
        // which case admission is still closed. Re-open it before re-arming
        // the shutdown guard: a bot that stays up but silently refuses every
        // message is a worse outage than the shutdown we just declined.
        slackHandler.cancelFollowupShutdownPreparation();
        // Nor did the shutdown happen: the stamps taken first are withdrawn (a later crash must not read graceful).
        slackHandler.cancelShutdownStamps();
        // Wording matters operationally: `clearAll()` aborts session-by-session,
        // so a refusal partway through leaves a MIX — earlier sessions already
        // stopped, the refused one (and any after it) still live. Claiming
        // "nothing was torn down" would send the operator looking for work that
        // is already gone.
        logger.error(
          'Shutdown stopped: follow-up queue freeze refused. Sessions whose freeze refused are still live; queries aborted before the refusal have already stopped. No subsequent teardown ran — retry the shutdown signal after the queue store recovers.',
          error,
        );
        isShuttingDown = false;
        return;
      }

      try {
        stopReportScheduler();
        stopLinkLeakReport();
        stopTokenBurnMonitor();

        // Stop cron scheduler
        if (cronScheduler) {
          cronScheduler.stop();
        }
        sessionPrWatch?.stop();
        prWatchDelivery?.stop();
        envSkillDelivery.stop();

        // Stop CCT usage refresh scheduler before TM so no pump fires mid-teardown
        if (usageRefreshScheduler) {
          usageRefreshScheduler.stop();
        }

        // Stop CCT OAuth refresh scheduler before TM for the same reason —
        // a tick firing mid-teardown could end up refreshing into a store
        // whose handles have already been released. Must come before the
        // token-manager teardown call immediately below (invariant locked
        // by `oauth-refresh-scheduler.test.ts`).
        if (oauthRefreshScheduler) {
          oauthRefreshScheduler.stop();
        }

        // Stop TokenManager lease reaper
        tokenManager.stop();

        // Notify all active sessions about shutdown
        await slackHandler.notifyShutdown();

        // Save sessions for persistence
        slackHandler.saveSessions();
        logger.info('Sessions saved successfully');

        // Save pending forms for persistence
        slackHandler.savePendingForms();
        logger.info('Pending forms saved successfully');

        // Stop A2T service
        await shutdownA2tService();
        await shutdownDictationA2tService();

        // Stop sub-agents (Trace: docs/current/plans/multi-agent/trace.md, S7)
        if (agentManager) {
          await agentManager.stopAll();
          logger.info('Sub-agents stopped');
        }
      } catch (error) {
        logger.error('Error during shutdown:', error);
      }

      const githubAuth = getGitHubAppAuth();
      if (githubAuth) {
        githubAuth.stopAutoRefresh();
        logger.info('GitHub App auto-refresh stopped');
      }

      // Hang up the phone lines (calls in progress end; records are flushed).
      try {
        await phoneService?.stop();
      } catch (error) {
        logger.error('Error stopping phone lines:', error);
      }

      // Stop conversation viewer
      try {
        await stopWebServer();
        logger.info('Conversation viewer stopped');
      } catch (error) {
        logger.error('Error stopping conversation viewer:', error);
      }

      // Land queued work-log lines before exit; bounded so a stuck disk cannot
      // hold the shutdown.
      {
        let flushTimer: NodeJS.Timeout | undefined;
        const flushed = await Promise.race([
          flushWorkLog().then(() => true),
          new Promise<false>((resolve) => {
            flushTimer = setTimeout(() => resolve(false), 2000);
          }),
        ]);
        clearTimeout(flushTimer);
        if (!flushed) logger.warn('Work log flush timed out during shutdown');
      }

      // SDK transport.close() escalates with timers, but timers cannot run after
      // process.exit(). Drain host-tracked Claude children first. A surviving
      // child is a failed shutdown: log it explicitly and exit non-zero instead
      // of relying on an unhandled rejection to reach the crash handler.
      try {
        await getClaudeChildProcessRegistry().drain();
      } catch (error) {
        logger.error('Claude child cleanup failed during shutdown:', error);
        clearDaemonReady(DATA_DIR);
        releasePidLock(DATA_DIR);
        process.exit(1);
      }

      // Release PID lock last — after all connections and children are torn down
      clearDaemonReady(DATA_DIR);
      releasePidLock(DATA_DIR);

      process.exit(0);
    };

    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);

    // Crash safety net: save sessions before unclean exit
    // SDK can throw uncaught exceptions (e.g., write to aborted process)
    // Uses console.error instead of logger — logger may not flush before process.exit
    process.on('uncaughtException', (error) => {
      console.error('CRASH: uncaught exception — saving sessions before exit', error);
      try {
        slackHandler.saveSessions();
        slackHandler.savePendingForms();
        console.error('CRASH: sessions saved successfully');
      } catch (saveError) {
        console.error('CRASH: failed to save sessions', saveError);
      }
      getClaudeChildProcessRegistry().killAllSync('SIGKILL');
      process.exit(1);
    });

    process.on('unhandledRejection', (reason) => {
      console.error('CRASH: unhandled rejection — saving sessions before exit', reason);
      try {
        slackHandler.saveSessions();
        slackHandler.savePendingForms();
        console.error('CRASH: sessions saved successfully');
      } catch (saveError) {
        console.error('CRASH: failed to save sessions', saveError);
      }
      getClaudeChildProcessRegistry().killAllSync('SIGKILL');
      process.exit(1);
    });

    // Periodic session auto-save (every 5 minutes)
    // Reduces session loss on crash to at most 5 minutes of data
    const SESSION_SAVE_INTERVAL = 5 * 60 * 1000;
    setInterval(() => {
      try {
        slackHandler.saveSessions();
        logger.debug('Periodic session auto-save completed');
      } catch (error) {
        logger.error('Periodic session auto-save failed', error);
      }
    }, SESSION_SAVE_INTERVAL);

    logger.info('Configuration:', {
      usingBedrock: config.claude.useBedrock,
      usingVertex: config.claude.useVertex,
      usingAnthropicAPI: !config.claude.useBedrock && !config.claude.useVertex,
      debugMode: config.debug,
      baseDirectory: config.baseDirectory || 'not set',
      mcpServers: mcpConfig ? Object.keys(mcpConfig.mcpServers).length : 0,
      mcpServerNames: mcpConfig ? Object.keys(mcpConfig.mcpServers) : [],
    });
  } catch (error) {
    logger.error('Failed to start the bot', error);
    process.exit(1);
  }
}

start();
