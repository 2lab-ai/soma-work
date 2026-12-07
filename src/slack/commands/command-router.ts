import { setCommandRouterProviders } from '@soma/slack/commands/command-router';
import type { ClaudeHandler } from '../../claude-handler';
import { getReportDeps } from '../../metrics';
import { userSettingsStore } from '../../user-settings-store';
import { getActiveUserTaskQueue } from '../../user-task-queue/active';
import { AdminHandler } from './admin-handler';
import { AgentInstallHandler } from './agent-install-handler';
import { AgentPlaceHandler } from './agent-place-handler';
import { AgentReleaseHandler } from './agent-release-handler';
import { AuthHandler } from './auth-handler';
import { AutoCompactHandler } from './autocompact-handler';
import { AutoskillHandler } from './autoskill-handler';
import { BypassHandler } from './bypass-handler';
import { CctHandler } from './cct-handler';
import { CloseHandler } from './close-handler';
import { CompactHandler } from './compact-handler';
import { CompactThresholdHandler } from './compact-threshold-handler';
import { ContextHandler } from './context-handler';
import { CronCommandHandler } from './cron-handler';
import { CwdHandler } from './cwd-handler';
import { DashboardHandler } from './dashboard-handler';
import { EffortHandler } from './effort-handler';
import { EmailHandler } from './email-handler';
import { EpicTasksHandler } from './epictasks-handler';
import { GoalHandler } from './goal-handler';
import { HelpHandler } from './help-handler';
import { InstructionsHandler } from './instructions-handler';
import { LangHandler } from './lang-handler';
import { LinkHandler } from './link-handler';
import { MarketplaceHandler } from './marketplace-handler';
import { McpHandler } from './mcp-handler';
import { MemoryHandler } from './memory-handler';
import { ModelHandler } from './model-handler';
import { NewHandler } from './new-handler';
import { NodeHandler } from './node-handler';
import { NotifyHandler } from './notify-handler';
import { OnboardingHandler } from './onboarding-handler';
import { PersonaHandler } from './persona-handler';
import { PluginsHandler } from './plugins-handler';
import { PromptHandler } from './prompt-handler';
import { QueueHandler } from './queue-handler';
import { RateHandler } from './rate-handler';
import { RenewHandler } from './renew-handler';
import { ReportHandler } from './report-handler';
import { RestoreHandler } from './restore-handler';
import { RollbackHandler } from './rollback-handler';
import { SandboxHandler } from './sandbox-handler';
import { SessionCommandHandler } from './session-command-handler';
import { SessionHandler } from './session-handler';
import { SkillForceHandler } from './skill-force-handler';
import { SkillsHandler } from './skills-handler';
import { UITestHandler } from './ui-test-handler';
import { UsageHandler } from './usage-handler';
import { UserSkillsListHandler } from './user-skills-list-handler';
import { VerbosityHandler } from './verbosity-handler';
import { WebhookHandler } from './webhook-handler';

setCommandRouterProviders({
  createHandlers: (deps) => {
    const newHandler = new NewHandler(deps as any);
    const skillForceHandler = new SkillForceHandler(undefined, deps as any);
    const goalHandler = new GoalHandler(deps as any);

    const claudeHandler = (deps as { claudeHandler: ClaudeHandler }).claudeHandler;

    // Admin-gated handlers are shared between the main handler loop (legacy
    // bare forms) and the `admin <command>` namespace delegation (#1076).
    const promptHandler = new PromptHandler(deps as any);
    const instructionsHandler = new InstructionsHandler(deps as any);
    const cctHandler = new CctHandler();
    const pluginsHandler = new PluginsHandler(deps as any);
    const sandboxHandler = new SandboxHandler();
    const uiTestHandler = new UITestHandler(deps as any);
    const adminHandler = new AdminHandler(deps as any, [
      promptHandler,
      instructionsHandler,
      sandboxHandler,
      pluginsHandler,
      cctHandler,
      uiTestHandler,
    ]);

    return {
      newHandler,
      skillForceHandler,
      goalHandler,
      // Probe used by the goal+skill preprocessor to skip when there's no
      // session; without it GoalHandler would eat the message and drop the
      // `$skill` suffix. See `CommandRouterHandlers.hasActiveSession`.
      hasActiveSession: (channel, threadTs) => claudeHandler.getSession(channel, threadTs) != null,
      handlers: [
        adminHandler,
        promptHandler,
        instructionsHandler,
        cctHandler,
        // Auth backend (#llmux runtime switch). Non-admin `auth` renders the
        // readonly card; mutating arms are admin-gated inside the handler.
        // slackApi + userSettingsStore power the `key` personal-key DM path.
        new AuthHandler(deps as any),
        new CwdHandler(deps as any),
        new McpHandler(deps as any),
        new DashboardHandler(),
        // `agent install` (#1529): only while config.json remoteNodes.registration is on — off, not a command.
        new AgentInstallHandler(),
        // `agent place <node>` (#1534): an admin's own card on the admin's own node — only while dispatch is on.
        new AgentPlaceHandler({
          sessions: {
            get: (channel, threadTs) => claudeHandler.getSession(channel, threadTs),
            keyOf: (channel, threadTs) => claudeHandler.getSessionKey(channel, threadTs),
            save: () => claudeHandler.saveSessions(),
          },
        }),
        // `agent release` (#1546): an admin frees this thread's session a node never confirmed — only while dispatch is on.
        new AgentReleaseHandler({ keyOf: (channel, threadTs) => claudeHandler.getSessionKey(channel, threadTs) }),
        // `node` (#1535, RN-3): my nodes, 내 맥에서 실행 for this thread's waiting card, my default run location, my node's
        // sandbox switch — only while both remote-node switches are on.
        new NodeHandler({
          sessions: {
            get: (channel, threadTs) => claudeHandler.getSession(channel, threadTs),
            keyOf: (channel, threadTs) => claudeHandler.getSessionKey(channel, threadTs),
            // RN-9 (#1540) — a card's chosen checkout is saved (review K11: a save that fails throws — the choice is
            // taken back); one live card per checkout of a node.
            save: () => claudeHandler.saveSessionsOrThrow(),
            all: () => claudeHandler.getAllSessions(),
          },
          queue: () => getActiveUserTaskQueue()?.queue,
          defaults: {
            get: (userId) => userSettingsStore.getUserDefaultRunNode(userId),
            set: (userId, nodeId) => userSettingsStore.setUserDefaultRunNode(userId, nodeId),
          },
        }),
        new MarketplaceHandler(deps as any),
        pluginsHandler,
        // Must precede `skillForceHandler`: `set autoskill $a, $b` contains
        // `$skill` tokens that SkillForceHandler would otherwise intercept and
        // inject instead of registering. AutoskillHandler.canHandle is narrow
        // (`^/?(set )?autoskill\b`) so it never steals unrelated messages.
        new AutoskillHandler(),
        new UserSkillsListHandler(),
        skillForceHandler,
        new SessionCommandHandler(deps as any),
        new BypassHandler(),
        sandboxHandler,
        uiTestHandler,
        new EmailHandler(),
        new RateHandler(),
        new PersonaHandler(),
        new SkillsHandler(),
        new MemoryHandler(),
        // Cron manage command — `cron`/`schedule` must be a routed command,
        // not plain text: plain text reaches the dispatch path where autogoal
        // can promote it to a session goal before the model sees it.
        new CronCommandHandler(undefined, { slackApi: (deps as any).slackApi }),
        new ModelHandler(deps as any),
        new VerbosityHandler(deps as any),
        new EffortHandler(deps as any),
        new NotifyHandler(),
        // #772 — `lang ko|en`: the user's display language (dashboard, thread, answers).
        new LangHandler(),
        // E4 ④a-2 — `epictasks on|off`: may this user make epic tasks (per user, off by default).
        new EpicTasksHandler(),
        new WebhookHandler(),
        new RestoreHandler(),
        newHandler,
        new OnboardingHandler(deps as any),
        new ContextHandler(deps as any),
        new RenewHandler(deps as any),
        new AutoCompactHandler(deps as any),
        new CompactThresholdHandler(deps as any),
        new CompactHandler(deps as any),
        // #743 — `rollback` / `롤백`: roll the model's context back before an input.
        new RollbackHandler(deps as any),
        goalHandler,
        new LinkHandler(deps as any),
        new CloseHandler(deps as any),
        new ReportHandler(getReportDeps()),
        new UsageHandler(deps as any),
        // `queue`/`큐` (A40). Registered like any other handler so
        // `classifyText` calls it a `control` through the same `canHandle`
        // probe — which is what lets it answer WHILE a turn is running, the
        // only time the follow-up queue is non-empty.
        new QueueHandler(deps as any),
        new HelpHandler(),
        new SessionHandler(deps as any),
      ],
    };
  },
});

export * from '@soma/slack/commands/command-router';
