/**
 * Builder for the streaming `Options` shape consumed by
 * `ClaudeHandler.streamQuery` (P1 of epic #1023).
 *
 * `streamQuery` historically inlined ~530 lines of `Options` assembly between
 * the auth env and the `query({ prompt, options })` loop. This builder
 * extracts that assembly verbatim — same logic, same ordering, same hook
 * composition — so the handler keeps only its lifecycle concerns (the streaming
 * loop, error/stderr attach).
 *
 * This file lives in the Claude-Code adapter zone, so (unlike the SDK-agnostic
 * `agent-runtime` port) it is allowed to import the concrete
 * `@anthropic-ai/claude-agent-sdk` `Options` type directly.
 *
 * Out of scope (kept in `streamQuery`):
 *   • The `buildQueryEnv` call — its `env` is passed *in* as `queryEnv`.
 *   • The `query({ prompt, options })` loop, `maybeThrowOneMUnavailable`,
 *     the `session.sessionId = message.session_id` init capture and `yield`.
 *   • The catch block's `error.stderrContent` attach — the builder only
 *     accumulates stderr and exposes it via `getStderrBuffer()`.
 */

import type { HookInput, HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk';
import { type SafeguardFlagInfo, safeguardFlagOf } from '@soma/common/safeguard';
import { projectVaultDir } from '@soma/process-shared/projects/memory.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isSdkEffortLevel } from 'soma-lib';
import type { ModelCommandContext } from 'somalib/model-commands/types';
import { getPermissionGatedServers, loadMcpToolPermissions } from 'somalib/permission/mcp-tool-permission-config';
import type { PermissionAdvice } from 'somalib/permission/shared-store';
import { isAdminUser } from '../../admin-utils';
import { moveLlmuxKeyToHelper } from '../../auth/llmux-key-helper';
import { withLlmuxEffortHeader } from '../../auth/query-env-builder';
import {
  buildRepoContextBlock,
  buildThinkingOption,
  type CompactHookBuilder,
  handleClaudeStderrChunk,
  resolveShowSummary,
} from '../../claude-handler';
import { getSandboxAllowUnavailable, getSandboxWeakerNetworkIsolation } from '../../config';
import { CONFIG_FILE, DATA_DIR, PLUGINS_DIR, SECRETS_DIR } from '../../env-paths';
import {
  checkEnvironmentToolAccess,
  checkEnvPluginMcpAccess,
  checkEnvSkillAccess,
  type EnvSkillRegistry,
  envPluginDirectories,
  envSkillReadableSkillDirs,
  envSkillRegistry,
  envSkillSandboxDenyRead,
} from '../../env-skill-registry';
import { envToolScope, githubMcpToolOf } from '../../env-tool-scope';
import { loadEnvironments } from '../../env-users';
import type { IncidentEvidence, IncidentEvidenceConfig } from '../../incident/evidence';
import { assertIncidentRequest, buildIncidentSdkOptions, type IncidentRequestLike } from '../../incident/sdk-options';
import { addUploadRoots } from '../../internal-mcp-servers';
import { mailboxEnvFor } from '../../mailbox/session-address';
import type { McpConfig, SlackContext } from '../../mcp-config-builder';
import { resolveModelProfile, thinkingOffFor } from '../../metrics/model-profile';
import { clampEffortToModel, modelCatalog } from '../../model-catalog';
import { isSafePathSegment, normalizeTmpPath } from '../../path-utils';
import type { SdkPluginPath } from '../../plugin/types';
import { getProjectMemoryStore, projectMemoryPromptBlock } from '../../project-memory-store';
import { ProjectTurnRefusedError, projectPromptOfTurn, projectTurnOf } from '../../projects/turn';
import { projectVault } from '../../projects/vault';
import {
  adminSandboxProfile,
  credentialPaths,
  credentialReadDenyRules,
  homeCredentialReadDenyRules,
  nodeCredentialPaths,
  protectedWriteDenyRules,
} from '../../sandbox/admin-sandbox-profile';
import { extendSandboxWithGrant, loadDeploySandboxGrant } from '../../sandbox/deploy-sandbox-grant';
import { DEV_DOMAIN_ALLOWLIST } from '../../sandbox/dev-domain-allowlist';
import { launchAllFrom, MCP_LAUNCH_DIR, mcpLaunchDir, wrapPluginLaunchers } from '../../sandbox/mcp-launch-dir';
import { projectConfigRoot } from '../../sandbox/project-config-root';
import { sandboxOffFor } from '../../sandbox/sandbox-state';
import {
  ensureClaudeTmpDir,
  projectTaskOwnData,
  tenantReadBoundary,
  throughLink,
  userUploadsDir,
} from '../../sandbox/tenant-read-boundary';
import { checkSecretAccess } from '../../secrets/secret-access';
import { loadServerToolsSection } from '../../secrets/secret-usage';
import { ADMIN_ONLY_SERVER_TOOLS } from '../../server-tools-admin/catalog';
import { jobOutputOf } from '../../session/cron-output';
import type { SessionRegistry } from '../../session-registry';
import { isPlanPending } from '../../task-turn/task-plan';
import type { ConversationSession, WorkflowType } from '../../types';
import { DEFAULT_THINKING_ENABLED, userSettingsStore } from '../../user-settings-store';
import {
  type ClaudeProcessOwner,
  createTrackedClaudeProcessSpawner,
  type RemoteClaudeProcessFactory,
} from '../claude-child-process-registry';
import { type ExecutionContext, executionContextFromSlack } from '../execution-context';
import {
  assertNodePlacement,
  checkoutGitGuards,
  NODE_TURN_HOOK_TIMEOUT_S,
  type NodePlacement,
  type NodeTurnClearances,
  type NodeTurnPolicy,
  type NodeTurnSettings,
  type NodeTurnsPort,
  NodeTurnUnavailableError,
  type NodeTurnWorkspace,
  type NodeUpload,
  nodeCardFolder,
} from '../node-placement';
import { approvalRecordPaths, secretStoreDenyRules } from '../policy/devops-secret-guard';
import { createNativeWriteCheck } from '../policy/native-write-boundary';
import { noPathFacts, type PathFactsHost } from '../policy/path-facts';
import { type PolicyPass, permissionAdviceBoard } from '../policy/permission-advice';
import { isStricterMode } from '../policy/permission-mode';
import { checkPlanPendingCall } from '../policy/plan-pending-guard';
import type { SafetyClassifier, SafetyVerdict } from '../policy/safety-classifier';
import {
  evaluateToolPolicy,
  INCIDENT_TOOL_POLICY_MATCHERS,
  type NodeTurnStage,
  TOOL_POLICY_MATCHERS,
  type ToolPolicyContext,
} from '../policy/tool-policy';
import { CLI_ARGV_DELIVERY, MAIN_TURN_DELIVERY } from './cli-delivery';

/**
 * Structural logger surface used by the builder. The concrete `Logger`
 * (`src/logger.ts`) satisfies this; kept local to avoid a hard dependency.
 */
/**
 * #854 — the task id of a Slack session that is an epic (a live root, not a child), when its owner
 * speaks; else undefined. The epic's tools act as its owner (its children start as the owner), so
 * they ride the owner's turns and the epic's wakes (sent as the owner) only — another user's word
 * in the thread runs as them, without them: the dashboard's rule for an epic tree (review #872).
 */
function slackEpicTaskId(
  session: { kind?: string; parentTaskId?: string; taskId?: string; ownerId?: string } | undefined,
  speaker: string,
): string | undefined {
  if (!session || session.kind !== 'epic' || session.parentTaskId) return undefined;
  if (!session.ownerId || session.ownerId !== speaker) return undefined;
  return session.taskId || undefined;
}

export interface BuildStreamOptionsDeps {
  logger: {
    debug(message: string, data?: unknown): void;
    info(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
  };
  getEffectivePluginPaths: () => SdkPluginPath[];
  buildModelCommandContext: (
    session: ConversationSession | undefined,
    slackContext: SlackContext | undefined,
  ) => ModelCommandContext | undefined;
  mcpConfigBuilder: {
    buildConfig(
      slackContext: SlackContext | undefined,
      ctx: ModelCommandContext | undefined,
      executionContext?: ExecutionContext,
    ): Promise<McpConfig>;
  };
  compactHookBuilder?: CompactHookBuilder;
  promptBuilder: {
    buildSystemPrompt(
      userId?: string,
      workflow?: WorkflowType,
      session?: ConversationSession,
      options?: { profileOnly?: boolean },
    ): string | undefined;
  };
  sessionRegistry: SessionRegistry;
  checkMcpToolPermission: (
    toolName: string,
    user: string,
    cfg: ReturnType<typeof loadMcpToolPermissions>,
    gated: string[],
  ) => string | null | undefined;
  /**
   * The deploy-time environment plugins (`plugin.envPlugins`) and where their skills live — what
   * step 6b of the policy checks a `Skill` call against. Absent → no environment skills.
   */
  getEnvSkillRegistry?: () => EnvSkillRegistry;
  /**
   * Enforcer of a step-6b denial: ask the admins for the skill (DM prompt + a notice in the
   * thread). Fire-and-forget from the hook; the request store dedupes repeated calls per thread.
   */
  onEnvSkillDenied?: (denial: EnvSkillDenial) => Promise<void>;
  /**
   * Enforcer of a secret-use denial (secret-access WU2, #1338): ask the admins whether this requester's tools may
   * use the secrets (the 3-answer card). Fire-and-forget from the hook; the request store dedupes per thread.
   */
  onSecretUseDenied?: (denial: SecretUseDenial) => Promise<void>;
  /**
   * Auto-mode safety classifier (guardian). Consulted only when the policy
   * returns the `classify` decision (a dangerous-rule hit in `auto` mode).
   * When absent, `classify` fails closed to `ask` — i.e. auto mode degrades to
   * the old "dangerous → ask the human" behaviour.
   */
  safetyClassifier?: SafetyClassifier;
  /**
   * Anthropic's safeguards blocked the guardian call about this session's tool
   * call (#904): halt the session — lock it, stop the running turn, post the
   * "세이프가드 에러" notice with the admin button. The hook denies the call and
   * stops the turn itself as well; this is where the lock is made durable.
   */
  onSafeguardFlag?: (sessionKey: string, flag: SafeguardFlagInfo) => void;
  /**
   * Operator config for the incident evidence collector (`rules/config.md` owns
   * the getter's name; this dep only needs the value). Consulted **only** on the
   * incident path. Absent there is fatal, not a fallback — see
   * `buildIncidentSdkOptions`.
   */
  getIncidentEvidenceConfig?: () => IncidentEvidenceConfig | null | undefined;
  /**
   * Host-side registry of what an incident attempt actually collected (the
   * collector's records, never a model-produced string), so the later result
   * validator can check the final message's citations against real observations
   * instead of trusting the model's prose. The request is passed alongside so
   * the registry can key by attempt without re-deriving it.
   */
  onIncidentEvidence?: (request: IncidentRequestLike, evidence: IncidentEvidence) => void;
  /** Parent of the non-admin CLI temp directories (default `CLAUDE_TMP_ROOT`); tests point it at a scratch dir. */
  claudeTmpRoot?: string;
  /**
   * #1531 — the main side's node-turn services (`src/remote-node/node-turns.ts`): how a card placed on a node runs
   * there. Absent on every production host until RN-5 opens dispatch — a placed card then does not start at all (never
   * on the main host). Only the test harness supplies it (`node-placement.no-dispatch.test.ts`).
   */
  nodeTurns?: NodeTurnsPort;
  /** #1768 — {@link NodeTurnRequest.stillWanted}. */
  nodeTurnWanted?: () => boolean;
}

/** A `Skill` call step 6b denied: who asked, for which environment skill, in which thread. */
export interface EnvSkillDenial {
  requesterId: string;
  /** `plugin:skill` */
  skillKey: string;
  channel: string;
  threadTs?: string;
}

/** #1532 — where the PreToolUse hook judges a node card's calls (#1534: on a turn not the node owner's). */
const NODE_HOOK_STAGE: NodeTurnStage = { at: 'hook' };

/** #1534 — the path facts of a node card's call before the node can be asked: none (every path check refuses). */
const NO_NODE_FACTS: PathFactsHost = noPathFacts('the node turn is not connected yet');

/** The reason prefix step 6b of `evaluateToolPolicy` denies with (`env-skill: <plugin:skill>`). */
const ENV_SKILL_REASON_PREFIX = 'env-skill: ';

/**
 * A call step 4 denied because it uses secrets the requester holds no grant for (secret-access WU2, #1338): who
 * asked, which secrets, through which tool and server, in which thread. Names only — never a value. The call is a
 * server-tools call, or one that acts on a server-tools server's section (`envToolScope`, #1578).
 */
export interface SecretUseDenial {
  requesterId: string;
  names: string[];
  /** The tool's own name: a server-tools tool without the `mcp__server-tools__` prefix, `gh` for dev-tools `gh`. */
  tool: string;
  server: string;
  /** The tool is an admin's by default (`ADMIN_ONLY_SERVER_TOOLS`, or its scope's): the card warns the admin. */
  adminOnlyTool: boolean;
  channel: string;
  threadTs?: string;
}

/** Step 4's reason (after `mcp-permission: `) for a call that waits on secret grants: `secret-use: a,b`. */
const SECRET_USE_REASON = 'secret-use: ';
const SECRET_USE_DENY_PREFIX = `mcp-permission: ${SECRET_USE_REASON}`;

/** What the model is told of a secret-use denial: the names, that the admins were asked, and to wait. */
function secretUseDenyMessage(names: readonly string[]): string {
  return (
    `Blocked: this call uses the secret${names.length > 1 ? 's' : ''} ${names.map((n) => `\`${n}\``).join(', ')}, which an admin has not ` +
    'allowed your tools to use yet. An approval request has been sent to the admins; when one approves, this thread ' +
    'receives a message to continue. Do not retry the call or work around it, and report that the step waits for ' +
    "admin approval. No model ever sees a secret value — the bot's tools use it for you."
  );
}

export interface BuildStreamOptionsInput {
  queryEnv: Record<string, string | undefined>;
  session?: ConversationSession;
  abortController?: AbortController;
  workingDirectory?: string;
  /** The turn's Slack event: its user is the context the turn runs under (#597); none → no tools, no bypass. */
  slackContext?: SlackContext;
  /** #1533 — the files this turn brings to its node, as they were staged for it (`session.nodeUploads`). */
  nodeUploads?: ConversationSession['nodeUploads'];
  /** The work session the spawned Claude Code process runs for — the process monitor groups its tree under it. */
  processOwner?: ClaudeProcessOwner;
}

export interface BuildStreamOptionsResult {
  options: Options;
  /** The level this turn runs, by the name a person chose it: `ultra` and `persistent` reach the SDK as `max`. */
  effort?: string;
  /** Reads the accumulated SDK child stderr (consumed by streamQuery's catch block). */
  getStderrBuffer: () => string;
}

/**
 * SDK 0.3 child-process env of every streaming turn.
 *   - The Slack adapter consumes TodoWrite snapshots, not SDK 0.3 task deltas.
 *   - The first turn waits for the bot's own MCP servers only: they run in this process, and the CLI waits for them
 *     whatever is set here (an incident attempt has its evidence tool). A server elsewhere connects while the turn
 *     runs. The model is told so, and its ToolSearch waits for that server.
 *   - The CLI joins the small frames of a message being written for half a second (`includePartialMessages` below): one
 *     line for each of them costs ten times the lines, and the bot reads every one. No frame is lost or reordered.
 */
export const STREAM_TURN_ENV = {
  CLAUDE_CODE_ENABLE_TASKS: 'false',
  CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '0',
  CLAUDE_CODE_STREAM_EVENT_HOLD_MS: '500',
} as const;

/**
 * Assemble the streaming `Options` object. Async because MCP config building
 * (`mcpConfigBuilder.buildConfig`) is async.
 *
 * The returned `options.stderr` callback accumulates every SDK child stderr
 * chunk into a buffer (exposed via `getStderrBuffer`) AND forwards to
 * `handleClaudeStderrChunk` for logging-policy — identical to the inline code.
 */
export async function buildStreamOptions(
  input: BuildStreamOptionsInput,
  deps: BuildStreamOptionsDeps,
): Promise<BuildStreamOptionsResult> {
  const { queryEnv, session, abortController, slackContext, processOwner } = input;
  const { logger } = deps;

  // A project's task runs with its project's memory instead of its owner's personal one, for its owner, in the sandbox,
  // on this host — or not at all (`projects/turn.ts`): never as an ordinary task.
  const projectTurn = projectTurnOf(session, slackContext?.user);
  if (projectTurn && 'refused' in projectTurn) throw new ProjectTurnRefusedError(projectTurn);
  if (session) session.turnOfProject = projectTurn?.project.id;

  // #1531 — a card placed on a node runs there or not at all: any placement present is checked (a damaged one is
  // refused), and a host without the node-turn port does not start the turn — never on the main host instead.
  const nodePlacement: NodePlacement | undefined =
    session?.nodePlacement === undefined ? undefined : assertNodePlacement(session.nodePlacement);
  if (nodePlacement && !deps.nodeTurns) {
    throw new NodeTurnUnavailableError('이 호스트는 아직 노드에서 턴을 실행하지 않습니다 (dispatch: RN-5)');
  }
  // A combination the node branch does not support is refused, never run here instead: the incident branch below
  // returns its own (local) spawner before the node branch is reached (review round 1 of #1549).
  if (nodePlacement && session?.incidentRequest !== undefined) {
    throw new NodeTurnUnavailableError('노드에 배치된 카드는 incident 세션으로 돌 수 없습니다');
  }

  // A node card's folder is the node's: nothing here makes or confines a folder on the main host for it.
  const workingDirectory = nodePlacement ? undefined : input.workingDirectory;
  // #1532 — a node card's policy at its endpoints (set with the hook below) and the turn's clearance records (set by
  // the node-turn port when the turn is prepared, before the CLI starts — so before the hook ever runs).
  let nodeTurnPolicy: NodeTurnPolicy | undefined;
  let nodeClearances: NodeTurnClearances | undefined;
  // #1534 — what the port prepared for the turn (before the CLI starts, so before the hook runs): whether the speaker is
  // the node's owner (the MCP list applies on their turns only) and where the node's path facts come from (D7).
  let nodePrepared: { readonly ownerTurn: boolean; readonly workspace: NodeTurnWorkspace } | undefined;

  // Set BEFORE the incident branch on purpose: none of them grants a capability, and the
  // incident path shares this `queryEnv` by reference, so it needs them too.
  // The hold is a default: an operator's own (`claude.env`) stays, an empty one too.
  const hold = queryEnv.CLAUDE_CODE_STREAM_EVENT_HOLD_MS ?? STREAM_TURN_ENV.CLAUDE_CODE_STREAM_EVENT_HOLD_MS;
  Object.assign(queryEnv, STREAM_TURN_ENV, { CLAUDE_CODE_STREAM_EVENT_HOLD_MS: hold });

  // Incident receiver sessions take a separate, minimal option surface and the
  // ordinary assembly below never runs — no MCP servers, no plugins, no
  // persona/skills/channel prompt, no sandboxed shell. Returning early (rather
  // than narrowing the ordinary options afterwards) is the point: a capability
  // added below can never leak into an incident attempt by omission.
  const incidentRequest = readIncidentRequest(session);
  if (incidentRequest) {
    const incidentModel =
      session?.model ?? (slackContext?.user ? userSettingsStore.getUserDefaultModel(slackContext.user) : undefined);
    const incidentOptions = buildIncidentSdkOptions(
      { request: incidentRequest, queryEnv, model: incidentModel, abortController },
      {
        logger,
        getIncidentEvidenceConfig: deps.getIncidentEvidenceConfig,
        onEvidence: deps.onIncidentEvidence,
      },
    );
    return attachStderrCapture(incidentOptions, logger, processOwner);
  }

  // agent-mailbox: the session's own address, so `mailbox send` from this session is from it and answers return here
  // (src/mailbox/session-address.ts). Only the mailbox owner's sessions with a Slack thread; empty otherwise.
  Object.assign(queryEnv, mailboxEnvFor(slackContext, session?.ownerId ?? slackContext?.user));

  const options: Options = {
    // MCP servers over stdin: their logins stay off the command line (`cli-delivery.ts`).
    ...MAIN_TURN_DELIVERY,
    // Load settings from filesystem for backward compatibility (Agent SDK v0.1.0 breaking change)
    settingSources: ['project'],
    // What the model writes, as it writes it. Two readers: the dashboard's live turn (`src/live-turn`, .prd/49 D21), and
    // the per-call usage of llmux's codex and grok providers, which send `message_start.usage = {0, 0}` and say what a
    // call used on its `message_delta` only (`sdk-message-to-event.ts#mapStreamEvent`; without it the sum of every
    // call of the turn was taken for the context, 2026-10-27).
    includePartialMessages: true,
    // Load plugins from PluginManager or fallback to local directory
    plugins: deps.getEffectivePluginPaths(),
    env: queryEnv,
  };

  // The context this turn runs under (#597, .prd/17 D2), derived from the
  // Slack-signed event. No context → no tools and no bypass: the old
  // `!slackContext → bypass` with no policy hook is gone (fail closed).
  const execCtx: ExecutionContext | undefined = slackContext?.user
    ? executionContextFromSlack({
        user: slackContext.user,
        sessionKey: deps.sessionRegistry.getSessionKey(slackContext.channel, slackContext.threadTs),
        workingDirectory,
        // #853 — plan mode on a Slack session too.
        planPending: isPlanPending(input.session?.taskPlan),
        // #854 — an epic's own turn (never a child's): the epic's tools ride it.
        epicTaskId: slackEpicTaskId(input.session, slackContext.user),
      })
    : undefined;
  const contextUser = execCtx?.userId;

  let mcpConfig: McpConfig | undefined;
  if (!execCtx) {
    logger.warn('No execution context — the turn runs with no tools and no bypass (#597)');
    options.tools = [];
    options.permissionMode = 'default';
  } else {
    // Get MCP configuration
    const modelCommandContext = deps.buildModelCommandContext(session, slackContext);
    // #1074 — slack-mcp says an upload's version from this conversation's artifact index.
    // A cron job made in a project's task is the project's, for whoever may start tasks there by themselves.
    const cronProject =
      projectTurn && slackContext && projectVault().mayInstruct(projectTurn.project, slackContext.user)
        ? projectTurn.project.id
        : undefined;
    // #1584 — a turn that does a cron job's work: slack-mcp also posts to the channels declared on the job, and asks
    // at every call what they are then.
    const { cronJobId, user: jobSpeaker } = slackContext ?? {};
    const jobOutput = cronJobId ? () => jobOutputOf(cronJobId, jobSpeaker) : undefined;
    const mcpSlackContext = slackContext && {
      ...slackContext,
      ...(session?.conversationId ? { conversationId: session.conversationId } : {}),
      ...(cronProject ? { cronProjectId: cronProject } : {}),
      ...(jobOutput ? { jobOutput } : {}),
      ...(projectTurn ? { projectTask: true as const } : {}),
    };
    mcpConfig = await deps.mcpConfigBuilder.buildConfig(mcpSlackContext, modelCommandContext, execCtx);
    options.permissionMode = mcpConfig.permissionMode;
    if (mcpConfig.allowDangerouslySkipPermissions) {
      options.allowDangerouslySkipPermissions = true;
    }

    if (mcpConfig.mcpServers) {
      options.mcpServers = mcpConfig.mcpServers;
    }
    if (mcpConfig.allowedTools && mcpConfig.allowedTools.length > 0) {
      options.allowedTools = mcpConfig.allowedTools;
    }
    if (mcpConfig.disallowedTools && mcpConfig.disallowedTools.length > 0) {
      options.disallowedTools = mcpConfig.disallowedTools;
    }
    if (mcpConfig.permissionPromptToolName) {
      options.permissionPromptToolName = mcpConfig.permissionPromptToolName;
      // SDK MCP calls default to a 60s stream-close timeout. Slack approvals
      // intentionally wait up to five minutes, so keep the SDK bridge open past
      // the handler timeout while preserving an operator override.
      if (slackContext && options.env && options.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT === undefined) {
        options.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT = '310000';
      }
    }
  }

  // The roots sandboxed Bash may write: the working directory (the SDK sandbox's
  // default) and `/tmp/{userId}` (`allowWrite`, mounted below). The policy hook
  // confines the native file tools of a non-admin to the same roots
  // (`native-write-boundary.ts`); with the sandbox off neither is confined.
  //
  // The sandbox is off only for an admin who turned it off on a host that allows it
  // (`SOMA_SANDBOX_OFF_ALLOWED`, env-access WU2 #1210), or for an environment user; otherwise the admin runs with
  // the admin profile. A project's task is in the sandbox whatever the switch says (ADR 0005 §6).
  const contextIsAdmin = contextUser ? isAdminUser(contextUser) : false;
  const sandboxOffRequested = contextUser ? userSettingsStore.getUserSandboxDisabled(contextUser) : false;
  const sandboxDisabled = contextUser ? sandboxOffFor(contextUser, { projectTask: projectTurn !== undefined }) : false;
  if (sandboxOffRequested && !sandboxDisabled && !projectTurn) {
    logger.warn('Sandbox off is not allowed on this host (SOMA_SANDBOX_OFF_ALLOWED): running sandboxed', {
      user: contextUser,
    });
  }
  // Admin profile (env-access WU2, #1210): every domain, gh's TLS check and local servers. Its temp directory is its
  // own, like every sandboxed session's (the read boundary below) — not the bot's. The write protection added to
  // every session still holds.
  const adminProfile = contextIsAdmin && !sandboxDisabled ? adminSandboxProfile() : undefined;
  const networkDisabled = contextUser ? userSettingsStore.getUserNetworkDisabled(contextUser) : false;
  const sandboxUserDir =
    contextUser && isSafePathSegment(contextUser) ? normalizeTmpPath(path.join('/tmp', contextUser)) : undefined;
  // An admin's native writes are held to the same roots as its sandboxed Bash, the temp directory
  // included (env-access WU2, #1210): a native Write anywhere else could replace a binary the bot runs.
  // Grows once the read boundary has made the session's own CLI temp directory (or an empty cwd): the check reads it
  // per call.
  const nativeWriteRoots: string[] | undefined = sandboxDisabled
    ? undefined
    : [...(workingDirectory ? [workingDirectory] : []), ...(sandboxUserDir ? [sandboxUserDir] : [])];

  // PreToolUse hooks — for every turn that has a context (D3).
  if (execCtx && mcpConfig) {
    const somaPermissionMode = mcpConfig.somaPermissionMode;
    // PreToolUse: a single unified policy hook (epic #1023 P5). All tool guards
    // — abort, ssh-ban, sensitive-path, cross-user, MCP grant, PR-issue
    // precondition, mode allow/classify — collapse into `evaluateToolPolicy`,
    // whose deny > classify/allow > pass precedence reproduces the prior multi-hook
    // SDK merge (deny from any guard wins over the bypass allow; a dangerous Bash
    // in auto mode goes to the safety classifier). Live state (abort signal, handoff
    // context) is resolved per call so mid-session aborts and handoff changes are honored.
    const policyUser = execCtx.userId;
    const policyIsAdmin = execCtx.isAdmin;
    const cachedPermConfig = CONFIG_FILE ? loadMcpToolPermissions(CONFIG_FILE) : {};
    const gatedServerNames = getPermissionGatedServers(cachedPermConfig);
    const hookSessionKey = execCtx.sessionKey;
    // A Slack thread grant applies to its thread (the user's standing grants still apply).
    const envSkillScope = slackContext
      ? { channel: slackContext.channel, threadTs: slackContext.threadTs }
      : { channel: execCtx.sessionKey };
    const envRegistry = deps.getEnvSkillRegistry?.();
    // Step 6d (an environment plugin's MCP tools) fails closed without the registry: the SDK starts
    // those servers for every session from the plugin files alone, so the list is then read from
    // config.json `plugin.envPlugins`, as `envSkillRegistry` does without a plugin manager. Read once,
    // on the first call that needs it.
    let envMcpRegistry = envRegistry;
    const getEnvMcpRegistry = (): EnvSkillRegistry => {
      envMcpRegistry ??= envSkillRegistry(undefined);
      return envMcpRegistry;
    };
    // Plan mode (SSOT 2026-11-02; any session since #853): a plan not started researches; step 6c refuses the work.
    const planPending = execCtx.planPending === true;

    // #1532 — the policy context of one call: the hook's, and (on a node card) a node endpoint's. One context, one
    // function: the endpoints decide nothing themselves (rules/permission.md).
    // #1534 (D7) — on a node card the path checks read the node's facts (`facts`, the turn's workspace), and the native
    // writers are held to the card's folder on the node — for admins too, whatever the node's sandbox (D3 off ≠ D7 off).
    const policyContext = (
      hookCwd: string,
      nodeStage: NodeTurnStage,
      facts: PathFactsHost = NO_NODE_FACTS,
    ): ToolPolicyContext => ({
      // The /tmp root the cross-user guard holds the turn to: the speaker's.
      user: policyUser,
      isAdmin: policyIsAdmin,
      mode: somaPermissionMode,
      aborted: abortController?.signal.aborted ?? false,
      isDangerousRuleDisabled: (ruleId) => deps.sessionRegistry.isDangerousRuleDisabled(hookSessionKey, ruleId),
      handoffContext: slackContext
        ? deps.sessionRegistry.getSession(slackContext.channel, slackContext.threadTs)?.handoffContext
        : deps.sessionRegistry.getSessionByKey(execCtx.sessionKey)?.handoffContext,
      // Step 4 runs for non-admins only. Host commands (`ssh_exec`, env-access WU2 #1210) and an environment
      // user's PR approvals and merges (`gh_pr`, WU3 #1211; dev-tools `gh` with `account`, #1578) are an admin's,
      // whatever the server-tools grants say; the other tools follow the grants. A secret grant (secret-access WU2)
      // opens any call on a server whose every secret it covers — never one that uses none. Which server a call
      // acts on, and whether it is admin-only, is `envToolScope`'s answer, one for every tool.
      checkMcpToolPermission: (name, toolInput) => {
        // An environment's grant opens every tool on its servers, admin-only ones included (WU4, #1212).
        const environment = envSkillScope
          ? checkEnvironmentToolAccess(name, toolInput, policyUser, envSkillScope, loadEnvironments())
          : undefined;
        if (environment === null) return null;
        // Without it, an admin-only tool stays shut (naming the environment, when it is one's server) …
        const scope = envToolScope(name, toolInput);
        const adminOnly = scope?.adminOnly ?? ADMIN_ONLY_SERVER_TOOLS.get(name);
        // … and an ordinary tool keeps following the server-tools grants, on an environment's server too. A merge or a
        // PR create through the dev-tools gh follows the grants of the github server's tool as well.
        const granted = (tool: string | undefined) =>
          tool !== undefined && gatedServerNames.length > 0
            ? (deps.checkMcpToolPermission(tool, policyUser, cachedPermConfig, gatedServerNames) ?? null)
            : null;
        const denied =
          adminOnly !== undefined
            ? (environment ?? adminOnly)
            : (granted(name) ?? granted(githubMcpToolOf(name, toolInput)));
        if (denied === null) return null;
        // One more way in (secret-access WU2, #1338): every secret the call uses is granted to the requester —
        // always, or in this thread. A call that uses no secret (a host command) never opens this way.
        if (scope?.server !== undefined) {
          const access = checkSecretAccess(name, toolInput, policyUser, envSkillScope, loadServerToolsSection());
          if (access.kind === 'covered') return null;
          if (access.kind === 'missing') return `${SECRET_USE_REASON}${access.names.join(',')}`;
        }
        return denied;
      },
      ...(nodePlacement
        ? {
            // RN-9 (#1540, D6-c) — the write root is the card's folder on the node: its chosen checkout, if any.
            checkNativeWrite: createNativeWriteCheck([nodeCardFolder(nodePlacement)], hookCwd, facts, {
              // Review K8 — nor the checkout's git hooks and git config.
              denied: checkoutGitGuards(nodePlacement),
            }),
            pathFacts: facts,
            // Review round 1 of #1564 — a relative path is judged where it lands from the card's folder on the node.
            pathCwd: hookCwd,
          }
        : nativeWriteRoots
          ? { checkNativeWrite: createNativeWriteCheck(nativeWriteRoots, hookCwd) }
          : {}),
      checkEnvSkillPermission: (tool, toolInput) =>
        envRegistry
          ? checkEnvSkillAccess(tool, toolInput, policyUser, envSkillScope, envRegistry, workingDirectory)
          : null,
      checkEnvPluginMcpPermission: (tool) =>
        checkEnvPluginMcpAccess(tool, policyUser, envSkillScope, getEnvMcpRegistry()),
      ...(planPending ? { checkPlanPending: checkPlanPendingCall } : {}),
      // #1531 (R15): the node-turn case of the policy (the native writers refused without the node's boundary).
      // #1532 (R4 · R5): and where the call is judged — the hook here, a node endpoint for the port.
      ...(nodePlacement ? { nodeTurn: { nodeId: nodePlacement.nodeId, stage: nodeStage } } : {}),
    });
    if (nodePlacement) {
      // The node endpoints' policy (#1532): the turn's own context at the stage the endpoint gives. An endpoint judges
      // MCP calls only — no path fact is asked there (any such check refuses).
      nodeTurnPolicy = (tool, toolInput, stage) =>
        evaluateToolPolicy(tool, toolInput, policyContext(nodeCardFolder(nodePlacement), stage));
    }
    /** #1534 — the hook's stage: on a node card, whether the speaker is the node's owner (the MCP list is theirs only). */
    const hookStage = (): NodeTurnStage =>
      nodePrepared?.ownerTurn === true ? { at: 'hook', ownerTurn: true } : NODE_HOOK_STAGE;

    const policyHook = async (
      input: HookInput,
      toolUseId?: string,
      hookOptions?: { signal?: AbortSignal },
    ): Promise<HookJSONOutput> => {
      const toolName = (input as { tool_name?: string }).tool_name || '';
      const toolInput = (input as { tool_input?: Record<string, unknown> }).tool_input;
      // The session's directory now (a worktree switch moves it): relative targets and
      // the repository of a new worktree are resolved from it, as the SDK does. On a node card: the node's.
      const hookCwd =
        (input as { cwd?: string }).cwd ||
        (nodePlacement ? nodeCardFolder(nodePlacement) : workingDirectory || process.cwd());
      // #1534 (D7) — a node card's call is judged on the node's path facts, asked over the turn's connection; without
      // them (the turn not prepared) every path check refuses.
      const judge = (facts?: PathFactsHost) =>
        evaluateToolPolicy(toolName, toolInput, policyContext(hookCwd, hookStage(), facts));
      const result = nodePlacement && nodePrepared ? await nodePrepared.workspace.judge(judge) : judge();
      // #1532 (R4) — on a node card the hook records what the policy (or the guardian) allowed, and what it puts to
      // the person; the node endpoints run an MCP call only against such a record (or a policy allow). Without the
      // records (the turn not prepared) nothing could run there: the call is denied.
      const record = (kind: 'clear' | 'pend'): boolean => {
        if (!nodePlacement) return true;
        if (!nodeClearances) return false;
        nodeClearances[kind](toolName, toolInput);
        return true;
      };
      // Z 2026-12-31 — the CLI may stop a Bash call the hook lets pass with a prompt of its own (its delete checks hold
      // in `bypassPermissions` too): the record says what the policy answered for exactly this call. Not on a node card:
      // the node gate answers its prompts, from its own records (sdk-mcp-gate.ts).
      const sandboxed = !sandboxDisabled;
      if (toolUseId) permissionAdviceBoard.forgetPass(hookSessionKey, toolUseId);
      const passed = (by: PolicyPass['by']): void => {
        if (toolName !== 'Bash' || !toolUseId || nodePlacement) return;
        permissionAdviceBoard.pass(hookSessionKey, toolUseId, toolName, toolInput ?? {}, {
          by,
          cwd: hookCwd,
          sandboxed,
        });
      };
      const unrecorded: HookJSONOutput = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked: this node turn is not ready to record its calls.',
        },
      };
      switch (result.decision) {
        case 'deny': {
          logger.warn('Tool policy denied call', { tool: toolName, user: policyUser, reason: result.reason });
          const envSkillKey = result.reason.startsWith(ENV_SKILL_REASON_PREFIX)
            ? result.reason.slice(ENV_SKILL_REASON_PREFIX.length)
            : null;
          // Enforce step 6b: ask the admins — only for a denial that names one skill (`plugin:skill`);
          // a read of other plugin files or an unnamed `Skill` call has no skill to grant. Never
          // awaited — the denial must reach the model now.
          if (envSkillKey?.includes(':') && deps.onEnvSkillDenied && slackContext) {
            void deps
              .onEnvSkillDenied({
                requesterId: policyUser,
                skillKey: envSkillKey,
                channel: slackContext.channel,
                threadTs: slackContext.threadTs,
              })
              .catch((err: unknown) =>
                logger.warn('Environment skill permission request failed', {
                  user: policyUser,
                  err: err instanceof Error ? err.message : String(err),
                }),
              );
          }
          // A call on a server that waits on secret grants (secret-access WU2): ask the admins with the 3-answer
          // card and tell the model which secrets wait. Never awaited — the denial must reach the model now. The
          // tool and server on the card are the call's scope (`gh_pr` and its `server`, `gh` and its `account`).
          if (result.reason.startsWith(SECRET_USE_DENY_PREFIX)) {
            const names = result.reason.slice(SECRET_USE_DENY_PREFIX.length).split(',').filter(Boolean);
            const scope = envToolScope(toolName, toolInput);
            if (deps.onSecretUseDenied && slackContext && names.length > 0) {
              void deps
                .onSecretUseDenied({
                  requesterId: policyUser,
                  names,
                  tool: scope?.tool ?? toolName,
                  server: scope?.server ?? '',
                  adminOnlyTool: (scope?.adminOnly ?? ADMIN_ONLY_SERVER_TOOLS.get(toolName)) !== undefined,
                  channel: slackContext.channel,
                  threadTs: slackContext.threadTs,
                })
                .catch((err: unknown) =>
                  logger.warn('Secret use permission request failed', {
                    user: policyUser,
                    err: err instanceof Error ? err.message : String(err),
                  }),
                );
            }
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: secretUseDenyMessage(names),
              },
            };
          }
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              ...(result.denyMessage ? { permissionDecisionReason: result.denyMessage } : {}),
            },
          };
        }
        case 'classify': {
          // Auto mode: a dangerous-rule hit. Consult the guardian classifier;
          // fail closed to `ask` when no classifier is wired or it errors.
          const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
          const verdict = deps.safetyClassifier
            ? await deps.safetyClassifier
                .classify({
                  toolName,
                  command,
                  toolInput: toolInput ?? {},
                  matchedRuleIds: result.matchedRuleIds ?? [],
                  cwd: hookCwd,
                  sandboxed,
                  user: policyUser,
                  // Default classifier model = the session's CURRENT model
                  // (#model-call-unify). Resolved on `options.model` earlier.
                  model: options.model,
                  // The SDK cancelling this hook (the turn stopped) stops the guardian call too.
                  ...(hookOptions?.signal ? { signal: hookOptions.signal } : {}),
                })
                .catch((err): SafetyVerdict => {
                  const blocked = safeguardFlagOf(err);
                  return {
                    verdict: 'ask' as const,
                    reason: `classifier threw (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
                    ...(blocked ? { safeguardFlag: blocked } : {}),
                  };
                })
            : ({ verdict: 'ask' as const, reason: 'no classifier wired (fail-closed)' } satisfies SafetyVerdict);
          // Anthropic's safeguards blocked the guardian (#904): the session cannot go on, and an `ask` here
          // would let the requester approve it. Deny the call, halt the session, stop the turn — only an
          // admin may retry (review R5, astra P1).
          if (verdict.safeguardFlag) {
            const flag = verdict.safeguardFlag;
            logger.warn('Guardian blocked by Anthropic safeguards — halting the session', {
              tool: toolName,
              user: policyUser,
              sessionKey: hookSessionKey,
              ...flag,
            });
            if (deps.onSafeguardFlag) {
              try {
                deps.onSafeguardFlag(hookSessionKey, flag);
              } catch (err) {
                logger.error('Safeguard halt from the guardian failed', {
                  sessionKey: hookSessionKey,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            // Fail closed without the halt port too: the live session is locked in memory.
            if (session && !session.safeguardHalt) session.safeguardHalt = { atMs: Date.now(), ...flag };
            if (abortController && !abortController.signal.aborted) abortController.abort('safeguard');
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason:
                  '🛡️ 세이프가드 에러 — Anthropic safeguards blocked the permission check for this call. ' +
                  'The session is halted; only an admin may retry.',
              },
            };
          }
          // The guardian's advice for the person, when the call reaches one (SSOT 2026-11-02 T2).
          const advice: PermissionAdvice | null = ('advice' in verdict && verdict.advice) || null;
          if (verdict.verdict === 'allow') {
            logger.info('Auto-mode classifier approved tool call', {
              tool: toolName,
              user: policyUser,
              rule: result.reason,
              reason: verdict.reason,
            });
            if (!record('clear')) return unrecorded;
            passed('guardian');
            return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
          }
          logger.warn('Auto-mode classifier escalating to Slack permission UI', {
            tool: toolName,
            user: policyUser,
            rule: result.reason,
            reason: verdict.reason,
          });
          // SSOT 2026-11-02 T2 — the prompt the SDK raises for this `ask` shows the
          // guardian's advice; null tells it the guardian gave none (no second call).
          permissionAdviceBoard.put(hookSessionKey, toolName, toolInput ?? {}, advice);
          if (!record('pend')) return unrecorded;
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } };
        }
        case 'allow':
          if (!record('clear')) return unrecorded;
          passed('policy');
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
        case 'ask':
          // #1532 — the node-card case: a call nobody allowed goes to the person (pass is not an allow on a node).
          if (!record('pend')) return unrecorded;
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } };
        default:
          // 'pass' → no policy opinion; defer to the SDK's own permission logic.
          return { continue: true };
      }
    };

    options.hooks = {
      ...options.hooks,
      // A planning turn's hook sees every tool (the incident session's one catch-all entry): step 6c
      // allow-lists research, so a tool outside TOOL_POLICY_MATCHERS (Monitor, Workflow, …) is refused
      // instead of running unhooked under bypassPermissions.
      PreToolUse: (planPending ? INCIDENT_TOOL_POLICY_MATCHERS : TOOL_POLICY_MATCHERS).map((matcher) => ({
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [policyHook],
        // A judgment that failed is not a yes: by default the SDK reports a throwing hook and runs the call.
        onFailure: 'block' as const,
      })),
    };

    // Compaction Tracking (#617): register PreCompact / PostCompact /
    // SessionStart hooks so we can post thread-visible start/end messages
    // and rebuild preservation context after SDK-driven compaction. When
    // the builder hasn't been wired (tests, non-Slack callers) this is a
    // no-op and compaction falls back to the stream-executor `compacting`
    // signal path.
    if (deps.compactHookBuilder && session && slackContext?.threadTs) {
      const compactHooks = deps.compactHookBuilder({
        session,
        channel: slackContext.channel,
        threadTs: slackContext.threadTs,
      });
      options.hooks = {
        ...options.hooks,
        PreCompact: [{ hooks: [compactHooks.PreCompact] }],
        PostCompact: [{ hooks: [compactHooks.PostCompact] }],
        SessionStart: [{ hooks: [compactHooks.SessionStart] }],
      };
    }
  }

  // Set model from session or user's default model
  if (session?.model) {
    options.model = session.model;
    logger.debug('Using session model', { model: session.model });
  } else if (contextUser) {
    const userModel = userSettingsStore.getUserDefaultModel(contextUser);
    options.model = userModel;
    logger.debug('Using user default model', { model: userModel, user: contextUser });
  }

  // Context-window env, driven by the canonical model profile
  // (`metrics/model-profile.ts` — the single resolver for window / blocking
  // limit / auto-compact trigger, so those three can no longer disagree. The
  // regex ladder that used to live here handed a `gpt-5.6-sol[1m]` session the
  // BARE model's 349k blocking limit while model-registry advertised 1M).
  //
  // Automatic compaction has ONE authority: the harness turn-end scheduler
  // (`session/compact-threshold-checker.ts#checkAndSchedulePendingCompact`),
  // which sizes every model from `resolveModelProfile` (ruling 2026-08-26).
  // The SDK's own automatic compaction is therefore switched off:
  //
  //   • DISABLE_AUTO_COMPACT=1 — read by the pinned SDK's `z0()` gate
  //     (cli.js: `if(S6(process.env.DISABLE_AUTO_COMPACT))return!1`), which
  //     guards the whole autocompact path. The `/compact` command itself stays
  //     enabled (only DISABLE_COMPACT would remove it), so the scheduler's
  //     next-turn `/compact` interception keeps working.
  //   • CLAUDE_CODE_AUTO_COMPACT_WINDOW is NEVER injected. It cannot be a
  //     second authority: the CLI clamps it to its OWN window for the model.
  //     Measured on CLI 2.1.321: `Jn()` = `Math.min(ff(model), value)` and
  //     `ff()` returned `WR1` = 200,000 for every id that CLI did not know, so
  //     a declared 750k trigger on `claude-fable-5[1m]` fired at ~167k — the
  //     premature compaction this work exists to remove. Since CLI 2.1.323
  //     an unknown id is assumed to have 1M instead (Claude Code changelog;
  //     not re-read in the 2.1.354 binary). Either way the window is the
  //     CLI's guess, not the profile's, so the rule stands.
  //   • CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE — the SDK's own formula on the
  //     profile's TRUE window (window − 20k output reserve − 3k safety),
  //     injected for EVERY model. There is no "does the SDK know this id?"
  //     classifier: where it does (bare claude ids, the generic `[1m]`
  //     opt-in) the value equals what it would have computed itself, and
  //     where it does not (the llmux codex family, non-claude catalog
  //     models) it replaces the CLI's guess — a ~177k hard block up to CLI
  //     2.1.322, a 1M-sized one (977k) since 2.1.323, too high for a 272k or
  //     500k codex / grok window. One rule beats a tier nobody can keep in
  //     sync with the pinned CLI.
  //
  // Operator-provided values (process env / config.json#claude.env) win — we
  // only fill keys that are unset, so an operator can hand SDK-native
  // compaction back by setting `DISABLE_AUTO_COMPACT=0` themselves.
  if (options.model) {
    const profile = resolveModelProfile(options.model);
    if (!options.env) options.env = {};
    const env = options.env;
    const wrote: string[] = [];
    if (env.DISABLE_AUTO_COMPACT === undefined) {
      env.DISABLE_AUTO_COMPACT = '1';
      wrote.push('DISABLE_AUTO_COMPACT');
    }
    if (env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE === undefined) {
      env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE = String(profile.sdkBlockingLimit);
      wrote.push('CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE');
    }
    // Report the WRITE, not the visit: when the operator already set both keys
    // this block changed nothing, and an "Injected …" line every turn would be
    // a lie printed at one line per query.
    if (wrote.length > 0) {
      logger.info('Injected SDK context-window env from model profile', {
        model: options.model,
        contextWindow: profile.contextWindow,
        wrote,
        disableAutoCompact: env.DISABLE_AUTO_COMPACT,
        blockingLimitOverride: env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE,
      });
    }
  }

  // Set effort level only when explicitly configured. The value is clamped
  // to the model's llmux-catalog effort menu (e.g. grok-4.5 has no
  // xhigh/max → clamp to high) — the SAVED session/user effort is never
  // mutated, only this per-query option.
  let ranEffort: string | undefined;
  if (session?.effort) {
    const clamped = options.model ? clampEffortToModel(options.model, session.effort) : session.effort;
    ranEffort = clamped;
    // `ultra` (kept only on the codex tiers whose catalog menu lists it) is not
    // an SDK/CLI `--effort` value, and no backend takes it on the wire: the
    // codex backend's strongest level is `max` (it 400s 'ultra', probed
    // 2026-11-02 — llmux #228 maps it the same way) and Claude models 400 it
    // too. It runs as `max`. Not through CLAUDE_CODE_EXTRA_BODY: that body
    // rides every request of the CLI process — a Claude subagent or the CLI's
    // own small-model calls would carry `ultra` and be refused.
    options.effort = (isSdkEffortLevel(clamped) ? clamped : 'max') as typeof options.effort;
    // `persistent` (Codex's persistent mode — only a model whose llmux menu lists it keeps it) cannot travel as
    // `--effort` either. llmux takes it in its `x-llmux-effort` request header (llmux #349) and reads that header on
    // codex requests only, so the Claude subagents and small-model calls of this CLI process are sent unchanged. The
    // SDK effort above stays `max` for Claude Code's own accounting.
    // An explicit session effort decides the header either way: an operator line left in `claude.env` must not keep
    // a session the owner switched to `high` in persistent mode.
    if (clamped === 'persistent') {
      if (!options.env) options.env = {};
      options.env.ANTHROPIC_CUSTOM_HEADERS = withLlmuxEffortHeader(options.env.ANTHROPIC_CUSTOM_HEADERS, clamped);
    } else if (options.env?.ANTHROPIC_CUSTOM_HEADERS !== undefined) {
      // An empty value, not a deleted key: an override that only removes a key could let an inherited value through.
      options.env.ANTHROPIC_CUSTOM_HEADERS = withLlmuxEffortHeader(options.env.ANTHROPIC_CUSTOM_HEADERS, undefined);
    }
    if (clamped !== session.effort) {
      logger.debug('Clamped session effort to model catalog menu', {
        model: options.model,
        requested: session.effort,
        effort: clamped,
      });
    } else {
      logger.debug('Using session effort', { effort: session.effort });
    }
  }

  // Set thinking config (adaptive reasoning toggle).
  // See `buildThinkingOption` JSDoc for why we explicitly opt into 'summarized'.
  {
    const thinkingEnabled =
      session?.thinkingEnabled ??
      (contextUser ? userSettingsStore.getUserThinkingEnabled(contextUser) : DEFAULT_THINKING_ENABLED);
    if (!thinkingEnabled) {
      // `disabled` — or, on a model that cannot turn thinking off (Opus 5.6 — the default — and Sonnet 5.6), adaptive
      // thinking with nothing shown at `low` effort, unless the session chose an effort above. One answer for both.
      const off = thinkingOffFor(options.model);
      options.thinking = off.thinking;
      if (off.effort && options.effort === undefined) options.effort = off.effort;
      logger.debug('Thinking off requested for session', {
        model: options.model,
        mode: off.thinking.type,
        effort: options.effort,
      });
    } else {
      const userShowThinking = contextUser ? userSettingsStore.getUserShowThinking(contextUser) : undefined;
      const showSummary = resolveShowSummary(session?.showThinking, userShowThinking);
      options.thinking = buildThinkingOption(true, showSummary);
      logger.debug('Thinking adaptive', { display: showSummary ? 'summarized' : 'omitted' });
    }
  }
  // Sandbox: enabled by default for all users. Only admin-toggled
  // `sandboxDisabled` (resolved above, with the write roots) skips it. When
  // sandbox is active, a dev-domain allowlist (`DEV_DOMAIN_ALLOWLIST`) is
  // applied to the network, strictly, unless the user turned the allowlist off
  // (`networkDisabled=true`): then every domain is allowed. Admins: every domain.
  //
  // Applies from the NEXT user turn \u2014 SDK sandbox config is captured at
  // `query()` init and OS-enforced (Seatbelt on macOS, bubblewrap on
  // Linux), so in-flight queries keep the previous policy.
  if (!sandboxDisabled) {
    // Fail closed (.prd/25-env-access-architecture.md §1): a session whose sandbox cannot start runs
    // no command, unless the host opted out explicitly (`SOMA_SANDBOX_ALLOW_UNAVAILABLE`).
    const allowUnavailable = getSandboxAllowUnavailable();
    const sandboxConfig: NonNullable<Options['sandbox']> = {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      failIfUnavailable: !allowUnavailable,
      allowUnsandboxedCommands: false,
    };
    if (allowUnavailable) {
      logger.warn(
        'Sandbox may run unavailable (SOMA_SANDBOX_ALLOW_UNAVAILABLE): the secret store is guarded by policy only',
      );
    }
    // Every model: the secret store is unreadable and unwritable, and no approval or grant record is
    // writable (.prd/25-env-access-architecture.md §2). The OS enforces it for every Bash spelling;
    // policy step 1b covers the native tools.
    // And (WU2, #1210) no model reads an ssh key or a login: host commands go through `ssh_exec`.
    sandboxConfig.filesystem = {
      denyRead: [SECRETS_DIR, projectVaultDir(DATA_DIR), ...homeSpellings().flatMap(credentialPaths)],
      denyWrite: [SECRETS_DIR, projectVaultDir(DATA_DIR), ...approvalRecordPaths()],
    };
    if (projectTurn && contextUser) {
      sandboxConfig.filesystem.denyRead?.push(...projectTaskOwnData(DATA_DIR, contextUser).closed);
    }
    // Mount only the user's /tmp/{userId} directory for writes.
    if (sandboxUserDir) {
      sandboxConfig.filesystem.allowWrite = [sandboxUserDir];
    }
    // macOS trustd lookups, so gh and other Go tools can check TLS certificates: the admin profile always, every other
    // sandboxed session when the host's operator turned it on.
    if (adminProfile) {
      sandboxConfig.enableWeakerNetworkIsolation = adminProfile.enableWeakerNetworkIsolation;
    } else if (getSandboxWeakerNetworkIsolation()) {
      sandboxConfig.enableWeakerNetworkIsolation = true;
      logger.debug('Weaker network isolation on for a non-admin sandbox (SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION)');
    }
    if (adminProfile) {
      // Every domain is allowed by the rule added to `settings.permissions.allow` below.
      sandboxConfig.network = { ...adminProfile.network, allowedDomains: [...adminProfile.network.allowedDomains] };
    } else if (networkDisabled) {
      // The allowlist turned off (`sandbox network off`): every domain for sandboxed commands — what the setting
      // promises everywhere it is shown. `*` opens the sandbox's network only, not native WebFetch's approvals (both
      // measured); without network settings the CLI would ask per domain instead.
      sandboxConfig.network = { allowedDomains: ['*'] };
    } else {
      // A domain off the allowlist is refused, not asked for: in bypass mode the CLI grants every ask, so an
      // allowlist that asks held nothing (measured).
      sandboxConfig.network = { allowedDomains: [...DEV_DOMAIN_ALLOWLIST], strictAllowlist: true };
    }
    // Deploy-workflow grant (`config.json#deploySandbox`, written per runner
    // by the fleet deploy): post-deploy QA, run in the requester's deploy
    // session, needs a few host directories and the QA environment's
    // hostnames. BOTH the turn's sender and the session owner must be listed
    // (one person when they are the same): someone else replying in the
    // thread runs without it, and so does a listed sender's turn in a session
    // an unlisted user owns — the owner may steer messages into a running
    // turn (`SessionRegistry.canInterrupt`), which would otherwise run them
    // under the grant. Domains only extend an active allowlist;
    // `networkDisabled` keeps every domain blocked.
    if (session?.workflow === 'deploy' && session.ownerId && contextUser) {
      const owner = session.ownerId;
      const grant = loadDeploySandboxGrant(CONFIG_FILE, logger);
      if (grant?.users.includes(contextUser) && grant.users.includes(owner)) {
        const added = extendSandboxWithGrant(sandboxConfig, grant, { network: !networkDisabled });
        if (added.paths + added.domains > 0) {
          // Counts only: the values are host topology.
          logger.info('Deploy sandbox grant applied', added);
        }
      }
    }
    // Environment plugins: a non-admin's Bash must not read them by any spelling (relative paths,
    // wildcards, symbolic links — what step 6b's text check cannot see). OS-enforced read deny
    // of their directories, unless the all-environment-skills grant opens them.
    if (contextUser && !isAdminUser(contextUser)) {
      // Without the plugin manager's registry, the environment plugins are read from config.json (fail closed).
      const envRegistry = deps.getEnvSkillRegistry?.() ?? envSkillRegistry(undefined, PLUGINS_DIR, CONFIG_FILE);
      const denyRead = envSkillSandboxDenyRead(envRegistry, contextUser);
      if (denyRead.length > 0) {
        sandboxConfig.filesystem = {
          ...(sandboxConfig.filesystem ?? {}),
          denyRead: [...(sandboxConfig.filesystem?.denyRead ?? []), ...denyRead],
        };
      }
    }
    options.sandbox = sandboxConfig;
    // No package cache env here (env-access WU2, #1210, astra R2): `options.env` is the CLI's
    // environment, and the stdio MCP servers it starts (`npx -y`, `uvx`) inherit it outside the
    // sandbox — a cache the model can write would then hold code the bot runs. Home caches stay the
    // bot's, read-only in the sandbox; a sandboxed install passes its own cache (`--cache /tmp/{uid}/npm`).
    logger.debug('Sandbox enabled', {
      user: contextUser,
      network: networkDisabled ? 'off' : 'on',
      domains: sandboxConfig.network?.allowedDomains?.length ?? 0,
    });
  } else {
    logger.info('Sandbox disabled by admin setting', { user: contextUser });
  }
  // Every session, the sandbox on or off: CLI deny rules for the secret store and the approval records
  // (.prd/25-env-access-architecture.md §1). The CLI matches them after its own path expansion, so they
  // also hold for a spelling relative to the session's directory, which policy step 1b cannot resolve.
  // And (WU2, #1210) no model writes the deployment, its data, or a file that runs outside the sandbox:
  // `Edit` rules cover Write and NotebookEdit, and the CLI merges their paths into the sandbox denyWrite.
  {
    const base = options.settings && typeof options.settings === 'object' ? options.settings : {};
    const deny = [
      ...(base.permissions?.deny ?? []),
      ...secretStoreDenyRules(),
      ...(projectTurn && contextUser
        ? projectTaskOwnData(DATA_DIR, contextUser).closed.flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`])
        : []),
      ...homeSpellings().flatMap(credentialReadDenyRules),
      ...homeSpellings().flatMap((home) =>
        protectedWriteDenyRules({
          roots: protectedRoots([...(sandboxUserDir ? [sandboxUserDir] : []), realTmpdir()], logger),
          home,
        }),
      ),
    ];
    const allow = [...(base.permissions?.allow ?? []), ...(adminProfile?.allowRules ?? [])];
    options.settings = {
      ...base,
      // Plan mode writes its plan file with the native Write tool, by default under the CLI's config
      // directory — outside a non-admin's write boundary, and inside the write-protected deployment
      // when the deployment holds that directory. Every session keeps its plans in the working
      // directory (the SDK requires a path within the project root).
      ...(contextUser ? { plansDirectory: '.claude/plans' } : {}),
      // The CLI's own memory is per working directory, beside the project's: a project task saves to one place.
      ...(projectTurn ? { autoMemoryEnabled: false } : {}),
      permissions: { ...(base.permissions ?? {}), deny, ...(allow.length > 0 ? { allow } : {}) },
    };
  }
  // Plan mode (SSOT 2026-11-02): a planning turn runs no shell — a skill's or command's inline `!` lines
  // included, which the SDK runs before the content reaches the model and without the PreToolUse hook
  // (trinity R5, fable P2 · astra P1). Every planning turn, the sandbox on or off.
  if (execCtx?.planPending === true) {
    const base = options.settings && typeof options.settings === 'object' ? options.settings : {};
    options.settings = { ...base, disableSkillShellExecution: true };
  }

  // Build system prompt with persona and workflow.
  // Rebuild gate (PLAN.md §2) — the prompt is expensive to rebuild (reads
  // files, formats memory, etc.) and every rebuild is a prompt-cache
  // miss. So we rebuild only at the three reset points
  //   (a) first turn           — `!session.sessionId`
  //   (b) post-compact         — `session.compactionOccurred === true`
  //   (c) no cached snapshot   — `!session.systemPrompt`
  // SSOT mutators (InstructionConfirmActionHandler.handleYes,
  // regenerateInstructionsSummaryIfStale) clear `session.systemPrompt`
  // on change so the next turn lands on branch (c) and rebuilds.
  const workflow = session?.workflow || 'default';
  const promptUserId = session?.ownerId || contextUser;
  // What the task knows of its project is kept until the owner changes the project: a rebuild for another reason brings
  // the same text, so what other tasks save meanwhile does not change a prompt that is already in use.
  // (The cached prompt is compared by its end: a goal's undo puts an older one back.)
  if (session && projectTurn) {
    const now = { projectId: projectTurn.project.id, ...projectPromptOfTurn(projectTurn) };
    const { projectPrompt: kept } = session;
    if (kept?.projectId !== now.projectId || kept.userRevision !== now.userRevision) session.projectPrompt = now;
  }
  const projectBlock = projectTurn ? session?.projectPrompt?.text : undefined;
  const shouldRebuild =
    !session ||
    !session.systemPrompt ||
    session.compactionOccurred === true ||
    !session.sessionId ||
    // Built for another project, or for none: also when the task was moved while that one was still being put together.
    session.systemPromptProject !== projectTurn?.project.id ||
    (projectBlock !== undefined && !session.systemPrompt.endsWith(projectBlock));

  // The channel's context: the Slack turn's.
  const channelContext = slackContext;

  let builtSystemPrompt: string | undefined;
  if (shouldRebuild) {
    builtSystemPrompt = projectTurn
      ? deps.promptBuilder.buildSystemPrompt(promptUserId, workflow, session, { profileOnly: true })
      : deps.promptBuilder.buildSystemPrompt(promptUserId, workflow, session);

    // Inject channel description as additional context
    if (builtSystemPrompt && channelContext?.channelDescription) {
      builtSystemPrompt = `${builtSystemPrompt}\n\n<channel-description source="slack">\n${channelContext.channelDescription}\n</channel-description>`;
    }

    // Inject structured repository context from channel registry.
    // This provides explicit repo identification so the model doesn't
    // have to guess from raw description.
    // A project's own repository first: its tasks work there whatever channel they run in.
    const ownRepo = projectTurn?.project.repo;
    const channelRepos = channelContext?.repos ?? [];
    const repos = ownRepo
      ? [ownRepo, ...channelRepos.filter((repo) => repo.toLowerCase() !== ownRepo.toLowerCase())]
      : channelRepos;
    const hasRepos = repos.length > 0;
    if (builtSystemPrompt && (hasRepos || channelContext?.confluenceUrl)) {
      builtSystemPrompt = `${builtSystemPrompt}\n\n${buildRepoContextBlock(repos, channelContext?.confluenceUrl)}`;
    }

    // Shared project memory of the channel's repos (SSOT 2026-10-23 T4) —
    // admin-curated notes, read-only for the model; a change clears the cached
    // prompt of the sessions in those channels (src/index.ts).
    if (builtSystemPrompt && hasRepos) {
      const repoNotes = projectMemoryPromptBlock(getProjectMemoryStore(), repos);
      if (repoNotes) builtSystemPrompt = `${builtSystemPrompt}\n\n${repoNotes}`;
    }

    // Last, and there even without a base prompt.
    if (projectBlock) builtSystemPrompt = [builtSystemPrompt, projectBlock].filter(Boolean).join('\n\n');

    // Cache the freshly-built prompt on the session so subsequent turns
    // skip the rebuild until the next reset / SSOT change.
    if (session) {
      session.systemPrompt = builtSystemPrompt || undefined;
      session.systemPromptProject = projectTurn?.project.id;
    }
  } else {
    // Reuse the cached snapshot. Skip channel / repo injection —
    // they were baked in at build time and don't change across turns
    // within the same logical session.
    builtSystemPrompt = session!.systemPrompt;
  }
  if (builtSystemPrompt) {
    // The CLI records a conversation's first system prompt and resumes with the record, whatever is sent later: a
    // project's owner is told that a change holds from the next turn, so there the prompt is sent as it is now.
    options.systemPrompt = projectTurn
      ? { type: 'custom', prompt: builtSystemPrompt, snapshot: false }
      : builtSystemPrompt;
    logger.info(`\uD83D\uDE80 STARTING QUERY with workflow: [${workflow}]`, {
      workflow,
      sessionId: session?.sessionId,
      model: options.model,
      promptLength: builtSystemPrompt.length,
      hasChannelDescription: !!channelContext?.channelDescription,
      repos: channelContext?.repos || [],
    });
  } else {
    logger.warn(`\uD83D\uDE80 STARTING QUERY with NO system prompt (workflow: [${workflow}])`);
  }

  // Set working directory \u2014 ensure it exists to prevent ENOENT on spawn
  if (workingDirectory) {
    if (!fs.existsSync(workingDirectory)) {
      logger.warn('Working directory does not exist, recreating', { workingDirectory });
      try {
        fs.mkdirSync(workingDirectory, { recursive: true });
      } catch (mkdirErr) {
        logger.error('Failed to recreate working directory', { workingDirectory, error: mkdirErr });
      }
    }
    if (fs.existsSync(workingDirectory)) {
      options.cwd = workingDirectory;
    }

    // Expand SDK's allowed directory scope to user's root /tmp/{userId} directory.
    // Without this, sibling directories (e.g., /tmp/{userId}/soma-work_xxx/) trigger
    // permission prompts even in bypass mode, because SDK treats only cwd as allowed.
    if (contextUser && isSafePathSegment(contextUser)) {
      const userRootDir = normalizeTmpPath(path.join('/tmp', contextUser));
      options.additionalDirectories = [...(options.additionalDirectories || []), userRootDir];
    }
  }

  // Resume existing session
  if (session?.sessionId) {
    options.resume = session.sessionId;
    logger.debug('Resuming session', { sessionId: session.sessionId });
  } else {
    logger.debug('Starting new Claude conversation');
  }

  // 1M context window is opt-in via the `[1m]` model-id suffix.
  // The Claude Agent SDK (≥ 0.2.111) detects the suffix, strips it before
  // the API call, and injects the `context-1m-2025-08-07` beta header
  // uniformly across API-key and OAuth auth — no runtime injection here.

  // Set abort controller
  if (abortController) {
    options.abortController = abortController;
  }

  // #1531 — a card placed on a node: what is assembled so far, narrowed to what means the same there, runs on the node.
  if (nodePlacement && deps.nodeTurns) {
    const sessionKey = processOwner?.sessionKey ?? execCtx?.sessionKey;
    if (!sessionKey) throw new NodeTurnUnavailableError('세션 키 없이 노드 턴을 시작할 수 없습니다');
    // #1533 — the turn's uploads go to the node once (this turn's spawn fetches them), then the session holds none —
    // once the turn is prepared (bot review of #1553): a turn refused before that keeps them for the next try.
    // #1768 — the turn's own, by argument: while it asks its node again, another turn may have staged its files there.
    const uploads = input.nodeUploads ?? [];
    // #1533 — the plugins by their paths here: the port bundles them by content hash, the node runs its own copies.
    // Environment plugins stay on the main host — their skills are granted per person here (step 6b).
    const envRegistry = deps.getEnvSkillRegistry?.() ?? envSkillRegistry(undefined, PLUGINS_DIR, CONFIG_FILE);
    const envDirs = envPluginDirectories(envRegistry).map((dir) => path.resolve(dir));
    const nodePlugins = (options.plugins ?? []).filter(
      (plugin) =>
        !envDirs.some(
          (env) => path.resolve(plugin.path) === env || path.resolve(plugin.path).startsWith(env + path.sep),
        ),
    );
    // Review R1 of #1553 — the ordinary assembly's plugin MCP boundary (#1241), for the node too: every stdio server a
    // plugin declares is wrapped in the plugin cache to start from `/` before the bundle is made (the node's `/` — the
    // node refuses a spawn whose servers would start from a `/` it can write), and a plugin whose servers cannot be
    // wrapped goes with its MCP off (the node loads it with `--plugin-dir-no-mcp`).
    const launchers = wrapPluginLaunchers(nodePlugins, MCP_LAUNCH_DIR, PLUGINS_DIR);
    if (launchers.turnedOff.length > 0) {
      logger.warn("A node turn's plugin MCP servers turned off: they could not be made to start from /", {
        plugins: launchers.turnedOff,
      });
    }
    const pluginDirs = launchers.plugins.map((plugin) => plugin.path);
    const mcpOffPluginDirs = launchers.plugins.filter((plugin) => plugin.skipMcpDiscovery).map((plugin) => plugin.path);
    const prepared = nodeTurnOptions(options, {
      placement: nodePlacement,
      port: deps.nodeTurns,
      ...(deps.nodeTurnWanted ? { stillWanted: deps.nodeTurnWanted } : {}),
      sessionKey,
      logger,
      processOwner,
      ...(nodeTurnPolicy ? { policy: nodeTurnPolicy } : {}),
      onClearances: (clearances) => {
        nodeClearances = clearances;
      },
      onPrepared: (prepared) => {
        nodePrepared = prepared;
      },
      // Review R1 of #1553 — a turn nobody known said (a host turn, a send with no signed-in actor) names no speaker:
      // the owner's sandbox-off switch never applies to it (#1534: it is not the owner's turn — notice and record).
      ...(contextUser && slackContext?.actorUnknown !== true ? { speaker: contextUser } : {}),
      ...(session?.ownerId ? { sessionOwner: session.ownerId } : {}),
      ...(slackContext ? { thread: { channel: slackContext.channel, threadTs: slackContext.threadTs } } : {}),
      pluginDirs,
      mcpOffPluginDirs,
      uploads,
      networkOff: networkDisabled,
      // Main parity — the speaker's main sandbox-off setting; the port applies it on the node owner's own turn only.
      speakerSandboxOff: sandboxOffRequested,
      ...(execCtx
        ? {
            settingsNow: () => ({
              sandboxOff: userSettingsStore.getUserSandboxDisabled(execCtx.userId),
              networkOff: userSettingsStore.getUserNetworkDisabled(execCtx.userId),
              stricterMode: isStricterMode(
                userSettingsStore.getUserPermissionMode(execCtx.userId),
                execCtx.permissionMode,
              ),
            }),
          }
        : {}),
    });
    if (session?.nodeUploads === input.nodeUploads) delete session?.nodeUploads;
    return { ...prepared, effort: ranEffort ?? options.effort };
  }

  // Project settings, the project MCP config and the `.claude` config trees come from an empty host directory no
  // model writes, not from the working directory: the CLI runs their commands outside the sandbox (env-access
  // #1242). CLAUDE.md and plan files still come from the working directory. Checked last, against every directory
  // this session writes once all of them are known — deploy grants included (astra R3), sandbox on or off.
  // Throws: the session does not start.
  const writeRoots = [
    ...(workingDirectory ? [workingDirectory] : []),
    ...(sandboxUserDir ? [sandboxUserDir] : []),
    ...(options.sandbox?.filesystem?.allowWrite ?? []),
  ];
  options.projectConfigRoot = projectConfigRoot(DATA_DIR, writeRoots);

  // Every stdio MCP server starts from `/`, not from the working directory, where its launcher (npx, uvx …) would
  // read package-manager config the model planted, or from any directory a launcher could walk up from (env-access
  // #1241). soma-work's servers are wrapped here; a plugin's are wrapped in its config in the plugin cache, so the
  // CLI still resolves everything else about them. Throws: the session does not start.
  const launchDir = mcpLaunchDir(writeRoots);
  if (options.mcpServers) options.mcpServers = launchAllFrom(launchDir, options.mcpServers);
  if (options.plugins && options.plugins.length > 0) {
    const launchers = wrapPluginLaunchers(options.plugins, launchDir, PLUGINS_DIR);
    if (launchers.turnedOff.length > 0) {
      logger.warn("Plugin MCP servers turned off: they could not be made to start outside the session's directory", {
        plugins: launchers.turnedOff,
      });
    }
    options.plugins = launchers.plugins;
  }

  // Reads: a sandboxed session — an admin's too — reads its own work area and the code it runs, nothing else of the
  // host (`src/sandbox/tenant-read-boundary.ts`). Last, once the plugins and the write roots are final. An admin who
  // needs the host turns the sandbox off, on a host that allows it.
  if (!sandboxDisabled && options.sandbox && contextUser && sandboxUserDir) {
    const envRegistry = deps.getEnvSkillRegistry?.() ?? envSkillRegistry(undefined, PLUGINS_DIR, CONFIG_FILE);
    const scope = slackContext
      ? { channel: slackContext.channel, threadTs: slackContext.threadTs }
      : execCtx
        ? { channel: execCtx.sessionKey }
        : undefined;
    applyTenantReadBoundary(
      options,
      {
        user: contextUser,
        userRoot: sandboxUserDir,
        workingDirectory,
        queryEnv,
        grantedSkillDirs: envSkillReadableSkillDirs(envRegistry, contextUser, scope),
        claudeTmpRoot: deps.claudeTmpRoot,
        nativeWriteRoots,
        projectTask: projectTurn !== undefined,
      },
      logger,
    );
  }
  // A shared thread's session folder lies in the owner's root: a non-admin speaker may still attach what it made
  // there, and what its commands wrote to the CLI temp directory.
  if (contextUser && !sandboxDisabled) {
    addUploadRoots(options.mcpServers?.['slack-mcp'], [workingDirectory, options.env?.CLAUDE_CODE_TMPDIR]);
  }

  // #1581 — the llmux key leaves the agent env (the shell, hooks and stdio MCP servers inherit it): the CLI reads it
  // through `apiKeyHelper` from a file the sandboxed shell cannot read. A local turn only — the incident and node-card
  // paths returned above (a node card's upstream is taken from this env on the main side, `llmUpstreamOf`).
  moveLlmuxKeyToHelper(options, logger);

  return { ...attachStderrCapture(options, logger, processOwner), effort: ranEffort ?? options.effort };
}

/**
 * Close a non-admin session's reads to its own work area (see `tenantReadBoundary`): the file tools
 * through the CLI's working-directory read block, the shell through the sandbox's read lists, and the
 * CLI's temp directory moved into the user's root.
 */
function applyTenantReadBoundary(
  options: Options,
  input: {
    user: string;
    userRoot: string;
    workingDirectory?: string;
    queryEnv: Record<string, string | undefined>;
    grantedSkillDirs: string[];
    claudeTmpRoot?: string;
    /** The native write check's roots: the temp directory and an empty cwd made here are the session's too. */
    nativeWriteRoots?: string[];
    /** A project's task: the owner's personal memory stays closed. */
    projectTask?: boolean;
  },
  logger: BuildStreamOptionsDeps['logger'],
): void {
  // A session folder the session replaced with a link would make the CLI treat where it points as the working
  // directory: the session does not start.
  if (input.workingDirectory && throughLink(input.workingDirectory, process.platform)) {
    throw new Error(`The session folder is reached through a link; not starting: ${input.workingDirectory}`);
  }
  // A session folder that could not be made leaves the CLI in the daemon's directory, which the file tools would
  // then treat as the working directory: the session does not start.
  if (input.workingDirectory && options.cwd !== input.workingDirectory) {
    throw new Error(`The session folder could not be made; not starting: ${input.workingDirectory}`);
  }
  // Without a session folder the CLI would run in the daemon's directory and the file tools would read it as their
  // working directory: give them an empty one instead.
  if (!options.cwd) {
    options.cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-no-cwd-'));
    input.nativeWriteRoots?.push(options.cwd);
    logger.warn('A turn without a session folder runs in an empty directory', { user: input.user });
  }
  // The user's root, also a working directory of the file tools, is kept only where it really is.
  if (options.additionalDirectories) {
    const linked = options.additionalDirectories.filter((dir) => throughLink(dir, process.platform));
    if (linked.length > 0) {
      logger.warn('Working directories reached through a link are left out', { user: input.user, dirs: linked });
      options.additionalDirectories = options.additionalDirectories.filter((dir) => !linked.includes(dir));
    }
  }
  const sandbox = options.sandbox as NonNullable<Options['sandbox']>;
  const filesystem = sandbox.filesystem ?? {};
  sandbox.filesystem = filesystem;
  const home = os.homedir();

  // The CLI's temp directory (cwd tracking, background output, TMPDIR of its commands) is otherwise one directory
  // shared by every user's session, under the closed temp root. Its own directory under a parent only the bot
  // writes, so the session cannot swap it — also for a speaker new to someone else's thread, who has no root yet.
  const claudeTmpDir = ensureClaudeTmpDir(input.user, input.claudeTmpRoot);
  if (claudeTmpDir) {
    if (!options.env) options.env = {};
    options.env.CLAUDE_CODE_TMPDIR = claudeTmpDir;
    filesystem.allowWrite = [...(filesystem.allowWrite ?? []), claudeTmpDir];
    input.nativeWriteRoots?.push(claudeTmpDir);
  } else {
    logger.warn("The session's temp directory could not be made: its shell keeps the CLI's default", {
      user: input.user,
    });
  }
  // Made before the lists are built: a missing directory is not opened. Thread files land in the uploads directory
  // mid-turn; the CLI writes its shell snapshot (which every command sources) on the first run of a config dir.
  const claudeConfigDir = input.queryEnv.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const uploads = userUploadsDir(DATA_DIR, input.user);
  for (const dir of [uploads, path.join(claudeConfigDir, 'shell-snapshots')]) {
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      logger.warn('A directory the session reads could not be made', { user: input.user, dir, error });
    }
  }
  const boundary = tenantReadBoundary({
    platform: process.platform,
    home,
    tmpdir: os.tmpdir(),
    writeRoots: [...(input.workingDirectory ? [input.workingDirectory] : []), ...(filesystem.allowWrite ?? [])],
    installDir: path.dirname(CONFIG_FILE),
    codeRoot: path.resolve(__dirname, '..', '..', '..'),
    dataDir: DATA_DIR,
    ownDataDirs: input.projectTask ? projectTaskOwnData(DATA_DIR, input.user).open : [path.join(DATA_DIR, input.user)],
    claudeConfigDir,
    ghConfigDir: input.queryEnv.GH_CONFIG_DIR,
    pluginPaths: (options.plugins ?? []).map((plugin) => plugin.path),
    grantedSkillDirs: input.grantedSkillDirs,
    // The mailbox owner's session sends mail with the client's settings file (`mailbox/session-address.ts`); TLS tools
    // read the host's certificate bundles wherever the environment points them.
    ownFiles: [options.env?.MAILBOX_CONFIG, ...TLS_BUNDLE_ENV.map((name) => options.env?.[name])].filter(
      (p): p is string => typeof p === 'string' && path.isAbsolute(p),
    ),
    denied: filesystem.denyRead ?? [],
  });
  if (boundary.redirected.length > 0) {
    logger.warn('Write roots reached through a link are not opened for reading', {
      user: input.user,
      roots: boundary.redirected,
    });
  }
  filesystem.denyRead = [...(filesystem.denyRead ?? []), ...boundary.denyRead];
  filesystem.allowRead = [...(filesystem.allowRead ?? []), ...boundary.allowRead];

  const base = options.settings && typeof options.settings === 'object' ? options.settings : {};
  options.settings = {
    ...base,
    permissions: {
      ...(base.permissions ?? {}),
      blockReadsOutsideWorkingDirectories: true,
      blockReadsExemptPaths: boundary.exemptPaths,
    },
  };
  logger.debug('Read boundary applied', {
    user: input.user,
    denyRead: boundary.denyRead.length,
    allowRead: boundary.allowRead.length,
    exempt: boundary.exemptPaths.length,
  });
}

/** Certificate bundles a TLS client reads from the environment (passed on by `inheritedAgentEnv`). */
const TLS_BUNDLE_ENV = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'];

/**
 * Capture Claude process stderr for debugging exit code 1 etc. Buffer every
 * chunk in `stderrBuffer` so rate-limit messages can be extracted on the error
 * path — `handleClaudeStderrChunk` is logging-policy only (it applies the
 * redaction/verbosity rules) and does NOT participate in buffering.
 *
 * Shared by both paths: an incident attempt spawns the same child process, so it
 * needs the same tracked spawner (abort must kill its children) and the same
 * stderr policy. Nothing here touches evidence or the auth env — the buffer
 * carries the child's stderr only.
 */
function attachStderrCapture(
  options: Options,
  logger: BuildStreamOptionsDeps['logger'],
  processOwner?: ClaudeProcessOwner,
  /** #1531 — a node turn's remote factory (the node-turn port's); absent: the local spawner, as before. */
  remote?: RemoteClaudeProcessFactory,
): BuildStreamOptionsResult {
  let stderrBuffer = '';
  options.stderr = (data: string) => {
    stderrBuffer += data;
    handleClaudeStderrChunk(logger, data);
  };
  options.spawnClaudeCodeProcess = remote
    ? createTrackedClaudeProcessSpawner(options.stderr, processOwner, remote)
    : createTrackedClaudeProcessSpawner(options.stderr, processOwner);

  return {
    options,
    getStderrBuffer: () => stderrBuffer,
  };
}

/**
 * #1531 — the options a node turn keeps from the ordinary assembly: they mean the same on the node. Everything else
 * stays behind — the plugin paths, the project config root and the sandbox profile (the node's own, #1533), the main
 * host's folders and read boundary; the MCP servers and the permission prompt go through the node-turn port (#1532:
 * relayed and gated). The system prompt goes as it is (#1533 — the CLI gets it on its stdin, not as a path). Fail
 * closed: an option added to the ordinary assembly later does not reach a node turn until it is listed here.
 */
const NODE_TURN_OPTION_KEYS = [
  'systemPrompt',
  'model',
  'effort',
  'thinking',
  'maxThinkingTokens',
  'includePartialMessages',
  'resume',
  'abortController',
  'permissionMode',
  'allowDangerouslySkipPermissions',
  'tools',
  'disallowedTools',
] as const;

/**
 * #1533 (D3) — a node turn's SDK sandbox, the node profile's: writes held to the card's folder (the CLI's own default —
 * no write root is added, so no path of either host is named), no command outside the sandbox, a node that cannot
 * sandbox runs none (fail closed). The network is the dev allowlist, strict — or every domain when the node's owner, in
 * their own turn, turned the allowlist off (review R1 of #1553: never another speaker's switch) — plus the node's
 * loopback turn proxy (its git helper and gh wrapper reach the main side through it); weaker network isolation lets gh
 * check TLS on macOS. Review round 1 of #1564 (D4: as on the main host) — no command reads a login of the node's home
 * (its keys, the gh login, cloud logins, the bot's own GitHub login on a node that also runs it: `nodeCredentialPaths`,
 * by `~`, which the node's CLI expands); the agent's own home is closed by the node itself (it alone knows where it is —
 * `node-profile.ts`).
 *
 * Review round 2 of #1564 — the owner's switch (`sandboxOff`, D3 "the owner can turn it off") turns off the card
 * folder as the only place written and the network allowlist, not the OS layer: on the owner's sandbox-off turn the
 * commands still run in the sandbox, reach every domain, read nothing the default profile denies — the node key stays
 * unreadable however a command spells its path — and write the card's folder, the node's whole registered work root
 * (review round 3 of #1564: D3 "writes held to the work root, the owner can turn it off" — other cards' folders too;
 * the node runs nothing from there: `runnablePath`, `node-profile.ts`) and the temp folder ({@link
 * NODE_SANDBOX_OFF_WRITE}). Not the rest of the disk (bot reviews at 83fb8c7d · 718a1319): the node runs code
 * outside the sandbox from places there — its CLI's own git, plugin hooks and MCP servers by PATH, the agent, links from
 * those into the home, settings they read — that no list could name all of; a program planted in one reads the key. No
 * command leaves the sandbox: `allowUnsandboxedCommands: false` ignores `dangerouslyDisableSandbox`, nothing is
 * excluded (a project's `excludedCommands` are ignored under this `--settings`, and a node turn loads no user settings —
 * `settingSources: ['project']`), and unix sockets stay shut (a socket of a program outside the sandbox — a terminal
 * multiplexer, a container daemon — would run a command outside it).
 *
 * #1647 — the CLI's sandbox also refuses every write to a `.git/config` and under a `.git/hooks` below its working
 * folder (the card's), with no setting of the pinned CLI to lift it (the runtime's `allowGitConfig` is not one it
 * takes): the node's `git` wrapper keeps a clone's git folder inside the clone as `.git-dir-<random>` (`turn-proxy.ts`,
 * real-CLI `node-card-git.real-cli.test.ts`). Exported for that test.
 */
export function nodeSandboxProfile(options: {
  /** The owner's own turn with the owner's sandbox switch off (the port's `sandbox: 'off'`). */
  readonly ownerSwitchOff: boolean;
  /** The node's registered work root (the port's — a node path), written by the owner's sandbox-off turn. */
  readonly workRoot?: string;
  /** The speaker's network allowlist switch, on the node owner's own turn only. */
  readonly networkOff: boolean;
}): NonNullable<Options['sandbox']> {
  return {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    enableWeakerNetworkIsolation: true,
    filesystem: {
      ...(options.ownerSwitchOff
        ? { allowWrite: [...(options.workRoot ? [options.workRoot] : []), ...NODE_SANDBOX_OFF_WRITE] }
        : {}),
      denyRead: nodeCredentialPaths(),
    },
    network: {
      ...(options.networkOff || options.ownerSwitchOff
        ? { allowedDomains: ['*'] }
        : { allowedDomains: [...DEV_DOMAIN_ALLOWLIST, NODE_TURN_PROXY_HOST], strictAllowlist: true }),
      // The git helper connects to the turn proxy directly (`curl --noproxy '*'`, so the turn token passes no other
      // proxy); the sandbox lets a command reach a loopback port only with local binding allowed (measured: without
      // it `git credential fill` was refused in a sandboxed node turn).
      allowLocalBinding: true,
    },
  };
}

/** The address a node's loopback turn proxy listens on (`packages/soma-agent/src/turn-proxy.ts`). */
const NODE_TURN_PROXY_HOST = '127.0.0.1';

/**
 * Review round 2 of #1564 — where an owner's sandbox-off node turn writes besides the card's folder (the CLI's own
 * default): the temp folder, outside the work root and the home (the node agent's `TURN_TEMP_ROOTS`,
 * `packages/soma-agent/src/node-env.ts`, names the same; the CLI's PATH there holds none of it).
 */
const NODE_SANDBOX_OFF_WRITE = ['/tmp', '/private/tmp'] as const;

/**
 * A node turn's options: the card's folder relative to the node's work root (#1533 — the port's), the env the port cut
 * (no main credential or path — the node's proxy is the CLI's LLM), the listed options of the ordinary assembly, project
 * settings from the root the node makes (#1533), the node's sandbox profile — its write root and network allowlist off
 * where the port says the owner's switch applies (D3; review round 2 of #1564: the sandbox itself stays on) — its
 * policy hook (which refuses the native file writers, R15), and the port's remote spawner. The
 * plugins go to the port by their paths here; the node puts its own copies in.
 */
function nodeTurnOptions(
  ordinary: Options,
  args: {
    readonly placement: NodePlacement;
    readonly port: NodeTurnsPort;
    readonly sessionKey: string;
    readonly logger: BuildStreamOptionsDeps['logger'];
    readonly processOwner?: ClaudeProcessOwner;
    /** #1532 — the turn's policy at a node stage (absent: no context, no MCP server reaches the node). */
    readonly policy?: NodeTurnPolicy;
    /** #1532 — where the hook finds the turn's clearance records. */
    readonly onClearances: (clearances: NodeTurnClearances) => void;
    /** #1534 — where the hook finds whether the turn is the node owner's and the node's path facts. */
    readonly onPrepared: (prepared: { readonly ownerTurn: boolean; readonly workspace: NodeTurnWorkspace }) => void;
    /** #1534 (V5.5) — the session's owner: the port checks the node is theirs. */
    readonly sessionOwner?: string;
    /** #1534 (V5.6) — the turn's Slack thread, for the owner's notice. */
    readonly thread?: { readonly channel: string; readonly threadTs?: string };
    /** #1533 — the turn's speaker (the owner's sandbox switch is the owner's turns only). */
    readonly speaker?: string;
    /** #1533 — the plugin folders here, environment plugins left out. */
    readonly pluginDirs: readonly string[];
    /** Review R1 of #1553 — those of {@link pluginDirs} whose MCP servers are off (they could not be wrapped). */
    readonly mcpOffPluginDirs: readonly string[];
    readonly uploads: readonly NodeUpload[];
    /** #1533 — the speaker turned the sandbox network allowlist off (applied on the node owner's own turn only). */
    readonly networkOff: boolean;
    /** Main parity — the speaker turned the sandbox off on the main host (applied on the node owner's own turn only). */
    readonly speakerSandboxOff: boolean;
    /** The speaker's settings as they stand when it is called. */
    readonly settingsNow?: () => NodeTurnSettings;
    readonly stillWanted?: () => boolean;
  },
): BuildStreamOptionsResult {
  const prepared = args.port.prepare({
    sessionKey: args.sessionKey,
    placement: args.placement,
    mainEnv: ordinary.env ?? {},
    ...(ordinary.model ? { model: ordinary.model } : {}),
    ...(ordinary.abortController ? { abort: ordinary.abortController.signal } : {}),
    ...(ordinary.mcpServers ? { mcpServers: ordinary.mcpServers } : {}),
    ...(ordinary.permissionPromptToolName ? { permissionPromptToolName: ordinary.permissionPromptToolName } : {}),
    ...(args.policy ? { policy: args.policy } : {}),
    ...(args.speaker ? { speaker: args.speaker } : {}),
    ...(args.speaker && args.speakerSandboxOff ? { speakerSandboxOff: true } : {}),
    ...(args.speaker && args.networkOff ? { speakerNetworkOff: true } : {}),
    ...(args.settingsNow ? { settingsNow: args.settingsNow } : {}),
    ...(args.stillWanted ? { stillWanted: args.stillWanted } : {}),
    ...(args.sessionOwner ? { sessionOwner: args.sessionOwner } : {}),
    ...(args.thread ? { thread: args.thread } : {}),
    pluginDirs: args.pluginDirs,
    ...(args.mcpOffPluginDirs.length > 0 ? { mcpOffPluginDirs: args.mcpOffPluginDirs } : {}),
    uploads: args.uploads,
  });
  args.onClearances(prepared.clearances);
  args.onPrepared({ ownerTurn: prepared.ownerTurn, workspace: prepared.workspace });
  // Project settings from the root the node makes (its `--project-config-root`): CLAUDE.md still from the folder.
  // Review round 1 of #1564 — every node turn, its sandbox on or off: the file tools read no login of the node's home
  // (the same deny rules as every main-host session, by `~`). The main side's own paths (its secret store, its records)
  // mean nothing there and are not named to the node: the policy judges them on the node's facts (step 1b).
  // Bot review of #1564 at 83fb8c7d (P1) — the CLI's own file writers write only its working folder (the card's): held
  // in the writer, on the node, as it writes — the main side's judgment (D7) reads the node's facts a moment before,
  // and a folder of the card the turn's own command swaps for a link in between is not what it judged.
  const options: Options = {
    // On argv, where the wire guard reads the spawn frame (#1532): the node's `--mcp-config` relays and `--settings`
    // (`cli-delivery.ts` — SDK 0.3.333 would send the MCP configs over stdin, which the guard never reads).
    ...CLI_ARGV_DELIVERY,
    settingSources: ['project'],
    plugins: [],
    env: prepared.env,
    cwd: prepared.cwd,
    settings: { permissions: { deny: homeCredentialReadDenyRules(), blockWritesOutsideWorkingDirectories: true } },
  };
  // Review R1 of #1553 (P2) — the speaker's network switch on the node owner's own turn only: anyone else's turn on it
  // (an admin's instruction, a turn nobody known said) keeps the default allowlist. Review round 2 of #1564 — every node
  // turn is sandboxed; the owner's switch (the port says when it applies) frees the writes and the network only.
  options.sandbox = nodeSandboxProfile({
    ownerSwitchOff: prepared.sandbox === 'off',
    ...(prepared.workRoot ? { workRoot: prepared.workRoot } : {}),
    networkOff: args.networkOff && prepared.ownerTurn,
  });
  const from = ordinary as Record<string, unknown>;
  const to = options as Record<string, unknown>;
  for (const key of NODE_TURN_OPTION_KEYS) if (from[key] !== undefined) to[key] = from[key];
  // RN-10b (review round 1 of #1679) — the policy hook outlasts a connection drop: never timed out (and passed) inside
  // the resume window.
  if (ordinary.hooks?.PreToolUse) {
    options.hooks = {
      PreToolUse: ordinary.hooks.PreToolUse.map((entry) => ({ ...entry, timeout: NODE_TURN_HOOK_TIMEOUT_S })),
    };
  }
  // #1532 (R6) — the MCP servers as the port made them: relays for the main side's, its in-process ones gated.
  if (Object.keys(prepared.mcpServers).length > 0) {
    options.mcpServers = prepared.mcpServers as Options['mcpServers'];
    // The prompt asks about a call only when it is one of the servers the node gets (gated: R5).
    const promptServer = ordinary.permissionPromptToolName?.split('__')[1];
    if (promptServer && prepared.mcpServers[promptServer] !== undefined) {
      options.permissionPromptToolName = ordinary.permissionPromptToolName;
    }
  }
  args.logger.info('A node card’s turn runs on its node', {
    nodeId: args.placement.nodeId,
    sessionKey: args.sessionKey,
    model: options.model,
    sandbox: prepared.sandbox,
    ownerTurn: prepared.ownerTurn,
    plugins: args.pluginDirs.length,
    uploads: args.uploads.length,
  });
  return attachStderrCapture(options, args.logger, args.processOwner, prepared.factory);
}

/**
 * Read the incident request off the session, structurally (the ingress unit owns
 * `types.ts`).
 *
 * **Absent is the only answer that means "ordinary session".** Anything present
 * must be a complete v1 request or the build throws: `session-registry.ts:2202`
 * restores `incidentRequest` verbatim for any non-null object — "any present
 * value keeps the session restricted (fail closed)" — so a truncated write or a
 * hand-edited sessions file really can present `{}` here. Answering "not an
 * incident" for that value would assemble the ORDINARY options (project
 * settings, plugins, skills, every MCP server, Bash) for a thread the handler
 * still treats as incident-owned and nobody is watching.
 */
function readIncidentRequest(session: ConversationSession | undefined): IncidentRequestLike | undefined {
  const candidate = (session as { incidentRequest?: unknown } | undefined)?.incidentRequest;
  if (candidate === undefined) return undefined;
  return assertIncidentRequest(candidate);
}

/**
 * What no model writes (env-access WU2, #1210), each as written and as the OS resolves it: the
 * configuration directory, the running code's root (it can differ from the configuration directory),
 * the bot's own directory, and the data and plugin directories. A root that is `/` or holds one of
 * `writeRoots` (the sandbox's own write roots) is a misconfiguration — a daemon started in `/` — and
 * protecting it would stop every session from writing at all: it is skipped and logged as an error.
 * A root that only holds a session's working directory is not skipped: what the session would write
 * there is code or configuration the bot runs.
 */
function protectedRoots(writeRoots: readonly string[], logger: BuildStreamOptionsDeps['logger']): string[] {
  const runtimeRoot = path.resolve(__dirname, '..', '..', '..');
  const roots = [path.dirname(CONFIG_FILE), runtimeRoot, process.cwd(), DATA_DIR, PLUGINS_DIR];
  const keep = writeRoots.flatMap(spellingsOf);
  return [...new Set(roots.flatMap(spellingsOf))].filter((root) => {
    const tooWide = root === path.parse(root).root || keep.some((k) => isWithinPath(k, root));
    if (tooWide) {
      logger.error('A protected root holds the sandbox write roots; not write-protecting it (check the daemon cwd)', {
        root,
      });
    }
    return !tooWide;
  });
}

/** True when `p` is `root` or inside it. */
function isWithinPath(p: string, root: string): boolean {
  const relative = path.relative(root, p);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * `p` as written and as the OS resolves it, when the two differ: through its deepest existing
 * ancestor when `p` does not exist yet (on macOS `/var/…` is `/private/var/…`).
 */
function spellingsOf(p: string): string[] {
  const missing: string[] = [];
  let current = p;
  for (let depth = 0; depth < 64; depth++) {
    try {
      const real = fs.realpathSync(current);
      const resolved = missing.length ? path.join(real, ...[...missing].reverse()) : real;
      return resolved === p ? [p] : [p, resolved];
    } catch {
      // Not there yet: try the parent.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.push(path.basename(current));
    current = parent;
  }
  return [p];
}

/** Both spellings of the home directory, for the rules about the files in it. */
function homeSpellings(): string[] {
  return spellingsOf(os.homedir());
}

/** The temp directory as the OS resolves it (on macOS `/var/folders/…` is `/private/var/folders/…`). */
function realTmpdir(): string {
  try {
    return fs.realpathSync(os.tmpdir());
  } catch {
    return os.tmpdir();
  }
}
