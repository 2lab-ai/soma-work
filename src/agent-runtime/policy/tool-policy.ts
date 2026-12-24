/**
 * Unified tool-call policy (ADR 0002 pass 2, epic #1023 P5).
 *
 * `ClaudeHandler.streamQuery` historically expressed its tool guards as a stack
 * of per-matcher `PreToolUse` hooks whose decisions the SDK merged with
 * `deny > allow` precedence. That works for the SDK backend but is unusable for
 * ACP (Track B P9), where soma's permission handler receives a *single*
 * permission request and must answer with one outcome.
 *
 * This module collapses those guards into one pure decision function,
 * `evaluateToolPolicy`, that both backends call:
 *   • SDK mode (P5, here): the streaming options builder registers a thin hook
 *     that resolves live state, calls `evaluateToolPolicy`, and maps the result
 *     to a `permissionDecision`. **No behavior change** — the precedence below
 *     reproduces the old multi-hook merge exactly.
 *   • ACP mode (P9, later): the ACP `requestPermission` handler calls the same
 *     function and maps the decision onto an ACP `PermissionOption`.
 *
 * Tiers, in order: hard-deny (its step 0: a turn placed on a remote node with
 * no write boundary for the node's files is refused the native file writers,
 * #1531 — with one, #1534 RN-5, the boundary judges the node's facts at step 3b
 * like any session's) → incident READ-ONLY (only when the session is an incident
 * receiver; it decides every call and the tier below never runs) →
 * allow/classify by permission mode. Then, on a node card only (#1532,
 * `ctx.nodeTurn.stage`), the node-card case: at the hook a `pass` is an `ask` (a
 * call nobody allowed is put to the person) — unless it is a tool of
 * {@link NODE_CARD_MCP_ALLOW} on the node owner's own turn (#1534), or the node
 * owner's own turn runs in auto or bypass mode (main parity: as the main host's SDK
 * runs a `pass`) — and at a node
 * endpoint (an MCP relay, an in-process SDK MCP server) only a call the hook
 * cleared or the policy allows outright runs — see {@link evaluateNodeCard}.
 *
 * Precedence (highest wins): **deny > classify/allow > pass**. `pass` means
 * "no policy opinion" — in SDK mode it maps to `{ continue: true }` (defer to
 * the SDK's own permission logic), NOT to an SDK `ask`; conflating the two
 * would force a Slack permission prompt where today the SDK silently proceeds.
 *
 * SDK-agnostic: this file imports only the pure guard primitives (no SDK type).
 */

import {
  ACCOUNT_NAME_REASON,
  classifyAccountGhArgv,
  isAccountName,
} from '@soma/process-shared/dev-tools/gh-account-argv.js';
import { classifyGhArgv } from '@soma/process-shared/dev-tools/gh-argv.js';
import { bypassBashPermissionDecision, isCrossUserAccess, isSshCommand } from '../../dangerous-command-filter';
import { hasAccountKey } from '../../env-tool-scope';
import { NATIVE_BYPASS_TOOLS } from '../../hooks/bypass-permission-guard';
import { handlePrIssuePrecondition } from '../../hooks/pr-issue-guard';
import {
  checkBashSensitivePaths,
  checkSensitiveGlob,
  checkSensitivePath,
  type SensitivePathResult,
} from '../../sensitive-path-filter';
import type { HandoffContext } from '../../types';
import { checkDevopsSecretCommand, checkDevopsSecretGlob, checkDevopsSecretPath } from './devops-secret-guard';
import { NATIVE_WRITE_TOOLS, type NativeWriteCheck } from './native-write-boundary';
import { NODE_AGENT_HOME_REASON, type PathFactsHost, PathFactsUnknown } from './path-facts';
import type { PermissionMode } from './permission-mode';

const PR_CREATE_MCP_TOOL = 'mcp__github__create_pull_request';

/**
 * The dev-tools MCP server's `gh` tool (`packages/mcp-servers/dev-tools`, input `{ args: string[], account? }`): gh run
 * as the bot outside the sandbox. Step 1b checks its argv with the classifier the server runs again before it spawns gh.
 * With an `account` key (#1578) it is an environment's GitHub account approving or merging one PR instead, and step 1b
 * checks the name and the two forms the server parses before it acts.
 */
export const DEV_TOOLS_GH_TOOL = 'mcp__dev-tools__gh';

/**
 * `classify` is the auto-mode-only outcome: the static layer flagged a
 * dangerous-rule hit, so instead of asking the human outright the caller must
 * consult the async safety classifier (guardian). The async PreToolUse hook
 * maps `classify` onto `allow` / `ask`; it never reaches the SDK directly.
 */
export type ToolPolicyDecision = 'allow' | 'deny' | 'classify' | 'pass' | 'ask';

export interface ToolPolicyResult {
  decision: ToolPolicyDecision;
  /** Human-readable reason, prefixed with the guard that decided. For audit logs. */
  reason: string;
  /**
   * Only set for the PR-issue, devops-secret, node-turn, native write boundary, plan-pending, env-skill and
   * env-plugin-mcp denies — the SDK surfaces this to the model via `permissionDecisionReason` (so it
   * can, e.g., write in the right place). Other denies intentionally carry no surfaced message (parity with the prior
   * hooks, which only the PR-issue guard set).
   */
  denyMessage?: string;
  /**
   * Dangerous-rule ids that fired, set ONLY for the `classify` decision so the
   * caller can hand them to the safety classifier as context.
   */
  matchedRuleIds?: readonly string[];
  /**
   * #1532 — set only on a node endpoint's `allow` that a clearance record made: that record's id. The endpoint
   * consumes exactly it (once) before it runs the call; a record already consumed refuses the call.
   */
  clearance?: string;
}

/**
 * The resolved facts `evaluateToolPolicy` needs. Mutable/live state (abort
 * signal, handoff context) is resolved by the *caller* at hook-fire time and
 * passed in, keeping this function pure and deterministically testable.
 */
export interface ToolPolicyContext {
  /** Slack user id of the session owner/initiator. */
  user: string;
  /** `isAdminUser(user)` — admins bypass the ssh / sensitive / write-boundary / mcp guards, except in an incident session. */
  isAdmin: boolean;
  /**
   * The session's permission mode (`mcpConfig.somaPermissionMode`). Governs the
   * allow / classify / pass decision after the (mode-independent) hard-deny tier:
   *   • `legacy` → `pass` (defer to the SDK per-tool prompt).
   *   • `bypass` → `allow` Bash and the native tools (unsafe — even dangerous Bash).
   *   • `auto`   → allow non-dangerous; a dangerous-rule hit → `classify`.
   * Other tools (`mcp__` …) get `pass`: no opinion beyond the deny tier. `pass` defers to the SDK,
   * which in `auto` and `bypass` runs with `bypassPermissions`, not an `allowedTools` restriction;
   * MCP grants are checked, for non-admins, by the deny tier's `checkMcpToolPermission` guard, and an
   * environment plugin's MCP tools by step 6d.
   */
  mode: PermissionMode;
  /** Live abort state at fire time (`abortController?.signal.aborted ?? false`). */
  aborted: boolean;
  /** Session-scoped dangerous-rule disable lookup (`sessionRegistry`). */
  isDangerousRuleDisabled: (ruleId: string) => boolean;
  /** Live handoff context; `undefined` → the PR-issue precondition is inactive. */
  handoffContext?: HandoffContext;
  /** Returns a deny reason for a permission-gated MCP tool, else null. */
  checkMcpToolPermission: (toolName: string, toolInput?: Record<string, unknown>) => string | null;
  /**
   * Native write boundary (`native-write-boundary.ts`): for a call of a
   * `NATIVE_WRITE_TOOLS` tool, a deny reason when a path it writes lands outside
   * the roots sandboxed Bash may write, else null. **Absent → native writes are not
   * confined** — a session whose sandbox an admin turned off, whose Bash is not
   * confined either. Admins are exempt, as from the other guards of the block.
   */
  checkNativeWrite?: NativeWriteCheck;
  /**
   * #1534 (D7) — where step 1b's secret-path checks read the file system: a remote node's facts for a card placed there
   * (the node answers, this function judges). **Absent → this host's file system** (every card not on a node).
   */
  pathFacts?: PathFactsHost;
  /**
   * Review round 1 of #1564 — on a node card, the card's folder on the node (the turn's current directory there): step
   * 1b judges a relative path where it lands from it. **Absent → a relative path is left to the CLI's own deny rules**
   * (every card not on a node, as before).
   */
  pathCwd?: string;
  /**
   * Returns a deny reason when a call of one of `ENV_GATED_TOOLS` reaches a deploy-time
   * environment plugin that `ctx.user` holds no admin grant for — the `Skill` tool naming one of
   * its skills, or a read of its files — else null. Consulted for non-admins only (step 6b):
   * environment skills run on an admin's approval.
   */
  checkEnvSkillPermission: (toolName: string, toolInput: Record<string, unknown>) => string | null;
  /**
   * Returns a deny reason (the plugin name) when a `PLUGIN_MCP_TOOL_PREFIX` tool is an MCP tool of a
   * deploy-time environment plugin that `ctx.user` holds no admin grant for — no grant of any of
   * that plugin's skills — else null. Consulted for non-admins only (step 6d): the SDK starts every
   * plugin's MCP servers for every session, so an environment plugin's tools run on the approval of
   * its skills.
   */
  checkEnvPluginMcpPermission: (toolName: string) => string | null;
  /**
   * Incident READ-ONLY mode. **Absent (the default) → nothing changes.**
   * Present → the session is an incident receiver: `isAdmin` is ignored (the
   * deny tier checks every caller as a non-admin) and the incident tier alone
   * decides what it lets through, so `mode` is never read either.
   */
  incidentReadOnly?: IncidentReadOnlyContext;
  /**
   * Plan mode (SSOT 2026-11-02, step 6c): set on a turn whose plan is not
   * started (`planPending`) — `checkPlanPendingCall` (`plan-pending-guard.ts`). A reason denies
   * the call in every mode, for admins too: the turn researches, the work starts on 시작.
   * **Absent → no plan gate.**
   */
  checkPlanPending?: (toolName: string, toolInput: Record<string, unknown>) => string | null;
  /**
   * The turn runs on a remote execution node (#1531, R15): set by the options builder for a placed card. Without the
   * node's write boundary in `checkNativeWrite` the native file writers are refused there — step 0, every mode, admins
   * too; with it (#1534, RN-5, D7 — the node's facts, this host's judgment) step 3b decides them. **Absent → not a node
   * turn: nothing changes.**
   */
  nodeTurn?: NodeTurnContext;
}

/** What the policy knows of a node turn (RN-5 adds its facts here). */
export interface NodeTurnContext {
  readonly nodeId: string;
  /**
   * #1532 — where the call is judged: at the turn's PreToolUse hook, or at a node endpoint (the main side's end of an
   * MCP relay or of an in-process SDK MCP server), where the node's CLI asks the main host to run the call. **Absent →
   * step 0 only** (the node case as #1531 left it).
   */
  readonly stage?: NodeTurnStage;
}

/**
 * #1532 (R4 · R5) — the node-card case's two places. At the `hook`, a `pass` (no policy opinion) is an `ask`: on a
 * node card nothing runs at a main-side endpoint without a policy allow or a person's approval. At an `endpoint`, the
 * call runs only when the turn is alive and the policy did not deny it, and either the clearance lookup finds a
 * record of it (the hook's allow, or a person's approval — the result then names that record) or the policy allows it
 * outright.
 */
export type NodeTurnStage =
  | {
      readonly at: 'hook';
      /**
       * #1534 — the turn's speaker is the node's owner (and so the card's: RN-5 checks the two are one at the spawn). On
       * such a turn a tool of {@link NODE_CARD_MCP_ALLOW} the tiers pass is allowed; on anyone else's (an admin's
       * instruction, D4 — the owner's node must not run calls on the speaker's authority unasked) it is asked. Absent:
       * not the owner's.
       */
      readonly ownerTurn?: boolean;
    }
  | {
      readonly at: 'endpoint';
      /** The turn's data connection is still open. */
      readonly turnAlive: boolean;
      /** The id of an unconsumed clearance record of exactly this call (tool, input digest), or null. */
      readonly cleared: (toolName: string, toolInput: Record<string, unknown>) => string | null;
    };

/** The native file writers a node turn is refused without the node's write boundary (R15; RN-5 brings the boundary). */
export const NODE_TURN_REFUSED_TOOLS: readonly string[] = ['Write', 'Edit', 'NotebookEdit'];

/**
 * #1534 (the #1534 comment, .prd/42 §4.1) — the MCP tools a node card runs with no person asked, on the node owner's
 * own turn only: read-only tools of soma's own servers, each answering with the speaker's own data only, admins included
 * (the card's thread, their model commands, their cron jobs' runs, their tool grants) — none sends, changes, runs a
 * command, reaches a host or uses a main-side secret. Not `cron_list` (an admin's is every user's jobs) nor
 * `queue_list` (the whole host's queue) — review round 1 of #1564. Exact names, matched exactly. At the hook a `pass` of
 * one of these is an `allow` (whose clearance record the endpoint consumes, once); at an endpoint the list allows
 * nothing on its own.
 */
export const NODE_CARD_MCP_ALLOW: readonly string[] = [
  'mcp__slack-mcp__get_thread_messages',
  'mcp__model-command__list',
  'mcp__cron__cron_history',
  'mcp__mcp-tool-permission__check_permission',
];

/** #1532 — surfaced to the model when a node endpoint refuses a call because the turn is over. */
export const NODE_CARD_TURN_ENDED_MESSAGE =
  'Blocked: this task turn on the remote node has ended, so the main host runs none of its calls any more. Do not retry the call.';

/** #1532 — surfaced to the model when a node endpoint refuses a call nobody cleared. */
export const NODE_CARD_NO_CLEARANCE_MESSAGE =
  'Blocked: on a remote node the main host runs an MCP tool call only when this turn’s permission check allowed exactly this call (or a person approved it), once. This call was not cleared, or its clearance was already used. Do not retry it the same way; call the tool again normally so it is checked, or report the step as blocked.';

/** Surfaced to the model when step 0 refuses a node turn's file write (no write boundary for the node's files). */
export const NODE_TURN_WRITE_DENY_MESSAGE =
  'Blocked: this task runs on a remote node, and the main host could not check where this file change would land on that node, so Write, Edit and NotebookEdit are refused for this turn. Do not retry the tool; report that the file change could not be made.';

/**
 * The incident session's entire tool surface: a list of exact MCP tool names.
 * Everything else — Bash, every native tool, subagents, unknown tools — is
 * denied.
 *
 * There is deliberately no "evidence root" option for native Read/Glob/Grep.
 * `evaluateToolPolicy` is pure, so it cannot `realpath()` a path; a lexical
 * prefix check would miss a symlink inside the root, a symlinked ancestor, and
 * anything planted between the decision and the read (TOCTOU). A caller-
 * asserted "the root is symlink-free" flag would put that guarantee in a place
 * this function cannot enforce, so evidence is read through the fixed read-only
 * MCP server tool instead.
 */
export interface IncidentReadOnlyContext {
  /**
   * Exact tool names (`mcp__<server>__<tool>`) of read-only MCP tools the
   * incident session may call. Built from the trusted server config by the
   * caller — matching is exact, never by prefix, wildcard or name inference,
   * so an `mcp__x__*` entry allows nothing.
   */
  allowedMcpTools: readonly string[];
}

function asStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Sensitive-path check dispatch — mirrors the per-matcher sensitive hooks
 * (`build-stream-options.ts`): Bash→command, Read→file_path, Glob→pattern+path,
 * Grep→path (only when present).
 */
function checkSensitiveForTool(toolName: string, input: Record<string, unknown>): SensitivePathResult | undefined {
  switch (toolName) {
    case 'Bash':
      return checkBashSensitivePaths(asStr(input.command));
    case 'Read':
      return checkSensitivePath(asStr(input.file_path));
    case 'Glob':
      return checkSensitiveGlob(asStr(input.pattern), typeof input.path === 'string' ? input.path : undefined);
    case 'Grep':
      return typeof input.path === 'string' && input.path ? checkSensitivePath(input.path) : { isSensitive: false };
    default:
      return undefined;
  }
}

const DEVOPS_SECRET_DENY_MESSAGE =
  'Blocked: reading GitHub or keychain credentials and touching the devops broker files is denied in every permission mode.';

/** Step 1b's message for the secret store (env-access WU1/WU2, #1209 #1210). */
const SECRET_STORE_DENY_MESSAGE =
  'Blocked: the secret store is closed to every model in every permission mode. Configuration names a secret ({"$secret": "<name>"}) and the bot and its MCP servers read it; use the MCP tool that needs the secret.';

/** Step 1b's message for an approval or grant record. */
const APPROVAL_RECORD_DENY_MESSAGE =
  'Blocked: approval and grant records are written only by the bot (the approval buttons and the dashboard), never by a model. Ask for the approval instead of editing the record.';

/**
 * #1534 — step 1b's reason when a remote node's path facts it needs are not there (the node did not answer in time,
 * or incompletely): the call is refused, never judged on a guess.
 */
export const NODE_PATH_FACTS_REASON = 'node path facts unavailable';

/** #1534 — step 1b's message for {@link NODE_PATH_FACTS_REASON}. */
export const NODE_PATH_FACTS_DENY_MESSAGE =
  "Blocked: the main host did not get the node's answer about where this path is (late or incomplete), so it cannot check the call and refuses it. Do not retry the same call right away; if it keeps happening, report that the node is not answering.";

/**
 * Review round 1 of #1564 — step 1b's reason when a node card's call names more paths than the node is asked about at
 * once (`MAX_PATH_FACTS_PER_ROUND` of `src/remote-node/workspace-host.ts`): refused for that, never judged on part of them.
 */
export const NODE_PATH_FACTS_LIMIT_REASON = 'node path facts over the limit';

/** Review round 1 of #1564 — step 1b's message for {@link NODE_PATH_FACTS_LIMIT_REASON} (the limit as a number). */
export const NODE_PATH_FACTS_LIMIT_DENY_MESSAGE =
  'Blocked: this call names more paths than the main host checks on a remote node at once (232), so it is refused as a whole. Split it into smaller calls that each name fewer paths.';

/**
 * Review round 1 of #1564 — step 1b's message for a node agent's own home (`NODE_AGENT_HOME_REASON`): its key and
 * settings, closed to every node turn, admins included.
 */
export const NODE_AGENT_HOME_DENY_MESSAGE =
  "Blocked: this is the node agent's own folder (its key and settings). No task on a node reads or changes it, admins included, whatever the node's sandbox. Do not retry it another way; work in the card's folder.";

/**
 * The message step 1b gives the model for a reason of `checkDevopsSecretForTool`. A dev-tools gh reason is the
 * classifier's own sentence (what is refused, and what to use instead), so it is passed on.
 */
function devopsSecretDenyMessage(toolName: string, reason: string): string {
  if (toolName === DEV_TOOLS_GH_TOOL) return `Blocked: ${reason}`;
  if (reason === 'secret store path') return SECRET_STORE_DENY_MESSAGE;
  if (reason === 'approval record') return APPROVAL_RECORD_DENY_MESSAGE;
  if (reason === NODE_PATH_FACTS_REASON) return NODE_PATH_FACTS_DENY_MESSAGE;
  if (reason === NODE_PATH_FACTS_LIMIT_REASON) return NODE_PATH_FACTS_LIMIT_DENY_MESSAGE;
  if (reason === NODE_AGENT_HOME_REASON) return NODE_AGENT_HOME_DENY_MESSAGE;
  return DEVOPS_SECRET_DENY_MESSAGE;
}

/** Step 2's message (env-access WU2, #1210): host commands go through server-tools. */
const SSH_BAN_DENY_MESSAGE =
  "Blocked: Bash ssh is not available to any model, admins included. Run a host command with the server-tools ssh_exec tool (admins); it uses the bot's own keys, which no model reads.";

/**
 * Surfaced to the model when step 6b denies an environment skill. The enforcing hook files the
 * admin approval request; on approval the requester's turn is sent again, so the model must
 * neither retry nor work around the denial.
 */
export const ENV_SKILL_DENY_MESSAGE =
  'Blocked: this call reaches an environment skill (calling it or reading its files), which runs only with an admin approval. When it names one skill, an approval request has been sent to the admins; when one approves, this thread receives a message to continue. Do not retry, do not read or follow the skill file another way, and report that the step waits for admin approval.';

/**
 * The prefix the SDK gives every MCP tool of a plugin's server: `mcp__plugin_<plugin>_<server>__<tool>`,
 * the plugin name as is. Step 6d consults `ctx.checkEnvPluginMcpPermission` for these names.
 */
export const PLUGIN_MCP_TOOL_PREFIX = 'mcp__plugin_';

/**
 * Surfaced to the model when step 6d denies an environment plugin's MCP tool. Nothing is filed for
 * the tool itself: the plugin opens when an admin approves one of its skills, which a denied
 * environment skill call asks for.
 */
export const ENV_PLUGIN_MCP_DENY_MESSAGE =
  "Blocked: this MCP tool belongs to an environment plugin, whose tools run only after an admin approves one of that plugin's skills for you in this thread. No approval request is sent for the tool itself. If a skill of that plugin covers this step, call that skill (its denial asks the admins); otherwise report that the step waits for admin approval. Do not retry the tool and do not work around it.";

/**
 * Surfaced to the model when step 6c denies a call: the plan is not started, so the turn
 * researches and submits the plan; the change itself goes into the plan.
 */
export const PLAN_PENDING_DENY_MESSAGE =
  "Blocked: this task's plan is not started yet. While planning, only reading and research run (Read, Glob, Grep, WebFetch, WebSearch, the reads of mcp__dev-tools__gh); the shell and every change wait. Put this step into the plan and submit it with plan_submit; it runs after the owner presses 시작. Do not retry it or work around it.";

/**
 * Devops-secret check dispatch — Bash→command, Read/Edit/Write→file_path, Grep→path,
 * Glob→pattern+path, the dev-tools gh tool→args (and `account`); any other tool → null. Defense in
 * depth: the real boundary is the devops broker's separate OS user, not this check; for dev-tools gh,
 * the server refuses the same argv itself.
 */
function checkDevopsSecretForTool(
  toolName: string,
  input: Record<string, unknown>,
  facts: PathFactsHost | undefined,
  cwd: string | undefined,
): string | null {
  try {
    switch (toolName) {
      case DEV_TOOLS_GH_TOOL: {
        // An `account` key, whatever its value, is the environment's account (.prd/44 §2.1): the name's shape, then the
        // two forms — never the bot classifier, so a call that names an account cannot run as the bot. Whether the name
        // is configured is step 4's (non-admins) and the server's. Admins too: this is step 1b.
        if (hasAccountKey(input)) {
          if (!isAccountName(input.account)) return ACCOUNT_NAME_REASON;
          const verdict = classifyAccountGhArgv(input.args);
          return verdict.ok ? null : verdict.reason;
        }
        // A missing or non-array `args` is refused too. `ok`, not the reason's truthiness, decides.
        const verdict = classifyGhArgv(input.args);
        return verdict.ok ? null : verdict.reason;
      }
      case 'Bash':
        return checkDevopsSecretCommand(asStr(input.command), facts, cwd);
      case 'Read':
        return checkDevopsSecretPath(asStr(input.file_path), facts, { cwd });
      case 'Edit':
      case 'Write':
        return checkDevopsSecretPath(asStr(input.file_path), facts, { cwd, write: true });
      case 'Grep':
        return checkDevopsSecretPath(asStr(input.path), facts, { cwd });
      case 'Glob':
        return checkDevopsSecretGlob(asStr(input.pattern), asStr(input.path), facts, cwd);
      default:
        return null;
    }
  } catch (error) {
    // #1534 — a remote node's fact this host does not have: the call is refused, never judged on a guess. (Why the
    // facts are missing is logged where they were asked, `workspace-host.ts`.) Review round 1 of #1564: a call that
    // names more paths than the node is asked about at once says so.
    if (error instanceof PathFactsUnknown) {
      return error.overLimit ? NODE_PATH_FACTS_LIMIT_REASON : NODE_PATH_FACTS_REASON;
    }
    throw error;
  }
}

/**
 * Incident READ-ONLY decision — allow the exactly-named read-only MCP tools,
 * deny everything else. Never returns `pass` or falls through: an unknown tool
 * (a future native tool, a browser tool, a subagent) lands on the final deny,
 * because `pass` would hand an unattended session back to the SDK's own
 * permission logic.
 *
 * Runs *after* the hard-deny tier, so a revoked MCP grant or an aborted session
 * still wins over an allow-listed evidence tool, and *before* the bypass/auto
 * tier, which it replaces entirely.
 */
function evaluateIncidentReadOnly(toolName: string, incident: IncidentReadOnlyContext): ToolPolicyResult {
  // Exact match, `mcp__` tools only: a native tool name in the allowlist can
  // never reach this branch, so a misconfigured list cannot grant Bash.
  if (toolName.startsWith('mcp__') && incident.allowedMcpTools.includes(toolName)) {
    return { decision: 'allow', reason: `incident-read-only: allow-listed evidence tool ${toolName}` };
  }
  return { decision: 'deny', reason: `incident-read-only: ${toolName} is not an allow-listed evidence tool` };
}

/**
 * Evaluate the policy for a single tool call. Pure — same inputs always yield
 * the same decision. Precedence: deny > classify/allow > pass; on a node card
 * the node-card case comes last ({@link evaluateNodeCard}).
 */
export function evaluateToolPolicy(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  ctx: ToolPolicyContext,
): ToolPolicyResult {
  const result = evaluateTiers(toolName, toolInput, ctx);
  const stage = ctx.nodeTurn?.stage;
  return ctx.nodeTurn && stage
    ? evaluateNodeCard(toolName, toolInput ?? {}, ctx.nodeTurn.nodeId, stage, ctx.mode, result)
    : result;
}

/**
 * The node-card case (#1532, .prd/42 §4.1, R4 · R5), applied to the tiers' result `result` for a call of a node
 * card. It only narrows, but for one thing: an endpoint's `allow` of a call the tiers left to the SDK or the person
 * (`pass`, `classify`) — and that only with a clearance record, which the hook made from the tiers' `allow` or a
 * person made by approving.
 *
 * - hook: `pass` → `allow` for a tool of {@link NODE_CARD_MCP_ALLOW} on the node owner's own turn (#1534); on the node
 *   owner's own turn in auto or bypass mode → `allow` too (main parity: the main host's SDK runs a `pass` unasked in those
 *   modes — `bypassPermissions` — so the owner's own node does the same; the hook's record still gates the endpoint);
 *   else `ask` (legacy on any turn, and every mode on anyone else's turn — R16: the node owner never borrows another
 *   speaker's mode); anything else as the tiers decided.
 * - endpoint: the turn over → deny; the tiers' deny → that deny; a clearance record of this call → `allow` naming it
 *   (looked up first, even when the tiers allow: a record left unconsumed would let the call run once more after a
 *   later `pass`); else the tiers' `allow` → that allow (no record); else (`pass`, `classify`) → deny.
 */
function evaluateNodeCard(
  toolName: string,
  input: Record<string, unknown>,
  nodeId: string,
  stage: NodeTurnStage,
  mode: PermissionMode,
  result: ToolPolicyResult,
): ToolPolicyResult {
  if (stage.at === 'hook') {
    if (result.decision !== 'pass') return result;
    if (stage.ownerTurn === true && NODE_CARD_MCP_ALLOW.includes(toolName)) {
      return { decision: 'allow', reason: `node-card: ${toolName} on node ${nodeId} is on the node owner’s list` };
    }
    if (stage.ownerTurn === true && mode !== 'legacy') {
      return {
        decision: 'allow',
        reason: `node-card: ${toolName} on node ${nodeId} runs as on the main host (${mode}, the node owner’s own turn)`,
      };
    }
    return { decision: 'ask', reason: `node-card: ${toolName} has no policy allow on node ${nodeId}; ask the person` };
  }
  if (!stage.turnAlive) {
    return {
      decision: 'deny',
      reason: `node-card: the turn on node ${nodeId} has ended`,
      denyMessage: NODE_CARD_TURN_ENDED_MESSAGE,
    };
  }
  if (result.decision === 'deny') return result;
  const cleared = stage.cleared(toolName, input);
  if (cleared !== null) {
    return { decision: 'allow', reason: `node-card: cleared by record ${cleared}`, clearance: cleared };
  }
  if (result.decision === 'allow') return result;
  return {
    decision: 'deny',
    reason: `node-card: no clearance for ${toolName} on node ${nodeId} (policy: ${result.decision})`,
    denyMessage: NODE_CARD_NO_CLEARANCE_MESSAGE,
  };
}

/** The tiers of the policy, without the node-card case: what every card is decided by. */
function evaluateTiers(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  ctx: ToolPolicyContext,
): ToolPolicyResult {
  const input = toolInput ?? {};
  const command = asStr(input.command);

  // ── DENY tier ──
  // Any guard that fires denies, and the first to fire returns its whole result: reordering
  // the guards never changes the decision, but can change the reported reason and denyMessage.

  // 0. Node turn (#1531, R15 — every mode, admins too): without the node's write boundary (#1534, RN-5: the node's
  //    facts, judged at step 3b) the native file writers are refused. First: no later step may allow them. (The abort
  //    guard below is for Bash alone, so the order between the two never matters.)
  if (ctx.nodeTurn && !ctx.checkNativeWrite && NODE_TURN_REFUSED_TOOLS.includes(toolName)) {
    return {
      decision: 'deny',
      reason: `node-turn: ${toolName} on node ${ctx.nodeTurn.nodeId} has no write boundary for the node's files`,
      denyMessage: NODE_TURN_WRITE_DENY_MESSAGE,
    };
  }

  // 1. Abort guard (Bash only): deny all Bash after session abort to stop
  //    SDK fire-and-forget writes.
  if (toolName === 'Bash' && ctx.aborted) {
    return { decision: 'deny', reason: 'abort-guard: session aborted' };
  }

  // 1b. devops-secret (every mode, admins too): stored GitHub/keychain credentials, the devops
  //     broker's paths, and a dev-tools gh argv its classifier refuses (gh runs as the bot, outside
  //     the sandbox). Not a dangerous-command rule, which auto mode classifies and bypass allows.
  const devopsSecret = checkDevopsSecretForTool(toolName, input, ctx.pathFacts, ctx.pathCwd);
  if (devopsSecret !== null) {
    return {
      decision: 'deny',
      reason: `devops-secret: ${devopsSecret}`,
      denyMessage: devopsSecretDenyMessage(toolName, devopsSecret),
    };
  }

  // 2. SSH ban (Bash) — every user, admins too (env-access WU2, #1210): no model runs ssh or reads a
  //    key; host commands go through server-tools' `ssh_exec`.
  if (toolName === 'Bash' && isSshCommand(command)) {
    return { decision: 'deny', reason: 'ssh-ban: ssh command', denyMessage: SSH_BAN_DENY_MESSAGE };
  }

  // 3-4. Admins bypass the sensitive and mcp guards (not the write boundary, below); an incident session gets
  //      no admin privilege.
  if (!ctx.isAdmin || ctx.incidentReadOnly) {
    // 3. Sensitive-path (Bash/Read/Glob/Grep).
    const sensitive = checkSensitiveForTool(toolName, input);
    if (sensitive?.isSensitive) {
      return { decision: 'deny', reason: `sensitive-path: ${sensitive.reason ?? 'sensitive location'}` };
    }
    // 3b. Native write boundary (NATIVE_WRITE_TOOLS): the roots sandboxed Bash may write.
    if (ctx.checkNativeWrite && NATIVE_WRITE_TOOLS.includes(toolName)) {
      const outside = ctx.checkNativeWrite(toolName, input);
      if (outside !== null) {
        return { decision: 'deny', reason: `write-boundary: ${outside}`, denyMessage: outside };
      }
    }
    // 4. MCP tool permission (mcp__ tools): checks the user's grants on every
    //    call, so a grant that expires mid-session is denied. The query-start
    //    `allowedTools` list only decides which tools run without a prompt.
    if (toolName.startsWith('mcp__')) {
      const denied = ctx.checkMcpToolPermission(toolName, input);
      if (denied !== null) {
        return { decision: 'deny', reason: `mcp-permission: ${denied}` };
      }
    }
  } else if (ctx.checkNativeWrite && NATIVE_WRITE_TOOLS.includes(toolName)) {
    // 3b for admins (env-access WU2, #1210): an admin's native writes are held to the roots its
    // sandboxed Bash may write, when the session sets them (the sandbox on). A native Write anywhere
    // else could replace a binary or a file the bot later runs outside every sandbox.
    const outside = ctx.checkNativeWrite(toolName, input);
    if (outside !== null) {
      return { decision: 'deny', reason: `write-boundary: ${outside}`, denyMessage: outside };
    }
  }

  // 5. Cross-user directory isolation (Bash, always — even in bypass mode).
  if (toolName === 'Bash' && isCrossUserAccess(command, ctx.user)) {
    return { decision: 'deny', reason: 'cross-user: another user directory' };
  }

  // 6. PR-issue precondition (#696) — handoff sessions must link a source issue
  //    before creating a PR, whichever tool creates it. deny here wins over the
  //    bypass allow below (the prior code relied on SDK deny>allow merge; the
  //    ordering here encodes it).
  if (
    ctx.handoffContext &&
    (toolName === 'Bash' || toolName === PR_CREATE_MCP_TOOL || toolName === DEV_TOOLS_GH_TOOL)
  ) {
    const result = handlePrIssuePrecondition({ toolName, toolInput: input, handoffContext: ctx.handoffContext });
    if (result.blocked) {
      return {
        decision: 'deny',
        reason: `pr-issue: ${result.reason ?? 'precondition failed'}`,
        denyMessage: result.message,
      };
    }
  }

  // 6c. Plan mode (SSOT 2026-11-02): a task whose plan is not started researches; the work —
  //     a write, a subagent, a changing command or MCP tool — waits for 시작. Every mode, admins
  //     too (the owner's contract, not a privilege). Below the deny steps above, so their reasons
  //     win; above the mode tier, so it also overrides that tier's allows.
  if (ctx.checkPlanPending) {
    const planDenied = ctx.checkPlanPending(toolName, input);
    if (planDenied !== null) {
      return { decision: 'deny', reason: `plan-pending: ${planDenied}`, denyMessage: PLAN_PENDING_DENY_MESSAGE };
    }
  }

  // ── INCIDENT READ-ONLY tier (hard, mode- and admin-independent) ──
  // An incident receiver session ends here: the tier below can never widen it.
  if (ctx.incidentReadOnly) {
    return evaluateIncidentReadOnly(toolName, ctx.incidentReadOnly);
  }

  // 6b. Environment skill (non-admins): a skill of a deploy-time environment plugin runs only on an
  //     admin's grant, whether the model calls it (`Skill`) or touches its files by hand. Below the
  //     incident tier, which already decides every call; above the mode tier, so it also
  //     overrides that tier's Bash and native-tool allows.
  if (ENV_GATED_TOOLS.includes(toolName) && !ctx.isAdmin) {
    const envDenied = ctx.checkEnvSkillPermission(toolName, input);
    if (envDenied !== null) {
      return { decision: 'deny', reason: `env-skill: ${envDenied}`, denyMessage: ENV_SKILL_DENY_MESSAGE };
    }
  }

  // 6d. Environment plugin MCP tool (non-admins): the SDK starts every plugin's MCP servers for every
  //     session, so an environment plugin's tools run only on an admin's grant of one of that
  //     plugin's skills. Placed with 6b, for the same reasons; above the mode tier, whose `pass`
  //     would leave the call to the SDK's `bypassPermissions`. Its own reason prefix: an
  //     `env-skill: ` denial files an admin request, and there is no skill to name here.
  if (!ctx.isAdmin && toolName.startsWith(PLUGIN_MCP_TOOL_PREFIX)) {
    const pluginDenied = ctx.checkEnvPluginMcpPermission(toolName);
    if (pluginDenied !== null) {
      return {
        decision: 'deny',
        reason: `env-plugin-mcp: ${pluginDenied} (${toolName})`,
        denyMessage: ENV_PLUGIN_MCP_DENY_MESSAGE,
      };
    }
  }

  // ── ALLOW / CLASSIFY tier (only reached when no deny fired) ──
  // Mode governs the outcome. Note `legacy` falls through to `pass` below so
  // the SDK runs its own per-tool permission prompt (the old accept/reject).

  // 7. Bypass mode (unsafe): allow Bash with no prompt — even a dangerous one.
  //    The hard-deny tier above still protects multi-tenant isolation
  //    (cross-user / ssh / sensitive / write boundary / mcp grant).
  if (ctx.mode === 'bypass' && toolName === 'Bash') {
    return { decision: 'allow', reason: 'bypass: unsafe allow-all Bash' };
  }

  // 8. Auto mode (default): non-dangerous Bash runs; a dangerous-rule hit is
  //    handed to the safety classifier via `classify`.
  if (ctx.mode === 'auto' && toolName === 'Bash') {
    const { decision, matchedRuleIds } = bypassBashPermissionDecision(command, ctx.isDangerousRuleDisabled);
    if (decision === 'ask') {
      // Defer to the guardian classifier instead of asking the human outright.
      return { decision: 'classify', reason: `auto-classify: ${matchedRuleIds.join(',')}`, matchedRuleIds };
    }
    return { decision: 'allow', reason: 'auto: non-dangerous Bash' };
  }

  // 9. Native tools run in bypass and auto mode alike. `mcp__` tools get no
  //    opinion here: `pass` defers to the SDK, which in auto and bypass runs with
  //    `bypassPermissions`, not an `allowedTools` restriction (grants: steps 4 and 6d).
  if (ctx.mode !== 'legacy' && NATIVE_BYPASS_TOOLS.includes(toolName)) {
    return { decision: 'allow', reason: `${ctx.mode}: native tool` };
  }

  // ── default: no policy opinion (legacy mode, or an ungoverned tool) → defer ──
  return { decision: 'pass', reason: 'no policy opinion' };
}

/** The tools step 6b consults `ctx.checkEnvSkillPermission` for: the `Skill` tool, the file readers and writers. */
export const ENV_GATED_TOOLS: readonly string[] = [
  'Skill',
  'Read',
  'Glob',
  'Grep',
  'Bash',
  'Write',
  'Edit',
  'NotebookEdit',
];

/**
 * Hook matchers covering every tool the policy decides on: Bash, the native tools, `mcp__` tools
 * (deny tier and steps 6, 6c, 6d only), `Skill` (step 6b only; every other `Skill` call gets `pass`),
 * and the native write tools outside `NATIVE_BYPASS_TOOLS` (step 3b only; the policy passes them
 * otherwise).
 *
 * The SDK compares a matcher made only of `[A-Za-z0-9_|]` as a `|`-list of exact tool names (Claude
 * Code CHANGELOG v2.1.195), so a bare `mcp__` matches no tool at all; `^mcp__` is a regular
 * expression and matches every MCP tool.
 */
export const TOOL_POLICY_MATCHERS: readonly string[] = [
  'Bash',
  NATIVE_BYPASS_TOOLS.join('|'),
  '^mcp__',
  'Skill',
  NATIVE_WRITE_TOOLS.filter((tool) => !NATIVE_BYPASS_TOOLS.includes(tool)).join('|'),
];

/**
 * Matchers for an incident READ-ONLY session — a single *catch-all* entry.
 *
 * `TOOL_POLICY_MATCHERS` deliberately enumerates the governed tools, so tools
 * outside it (`EnterPlanMode`, `AskUserQuestion`, a native tool a future SDK adds) never
 * reach the hook. That is correct for a normal session and fatal for an
 * incident one, whose whole contract is "deny everything not named". The SDK's
 * `HookCallbackMatcher.matcher` is optional and an omitted matcher fires for
 * every tool (`sdk.d.ts:666`; the repo already registers the compaction hooks
 * this way), so the incident wiring registers one matcher-less entry.
 *
 * Kept separate rather than widening `TOOL_POLICY_MATCHERS`: a catch-all in a
 * normal session would route previously-unhooked tools through the policy and
 * change their SDK-side outcome.
 */
export const INCIDENT_TOOL_POLICY_MATCHERS: readonly (string | undefined)[] = [undefined];
