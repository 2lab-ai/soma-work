/**
 * PR-issue precondition guard (#696, Jira-extension #885).
 *
 * Pure function called by the unified tool policy
 * (`src/agent-runtime/policy/tool-policy.ts`, `evaluateToolPolicy`). Enforces the issue-link precondition documented in
 * `src/local/skills/using-z/SKILL.md` §Session Handoff Protocol on PR-creation
 * tool calls (`Bash gh pr create`, the dev-tools `gh pr create` and
 * `mcp__github__create_pull_request`) for sessions started via z handoff.
 *
 * Spec: docs/archive/features/pr-issue-precondition/spec.md (v2.1; #885 adds Jira branch)
 * Trace: docs/archive/features/pr-issue-precondition/trace.md (v2.1)
 *
 * Activation: the caller (tool policy) only invokes this guard when
 * `session.handoffContext` is set — guard takes it as a REQUIRED arg.
 * Sessions without handoffContext (legacy / non-z) bypass enforcement
 * entirely (out of scope for #696).
 *
 * Source URL providers (#885):
 *   - GitHub  — `https://.../issues/<number>` → expects `Closes #<n>` in body
 *   - Jira    — `https://<tenant>.atlassian.net/browse/<KEY>-<NUM>` → expects
 *               `Closes <KEY>` (case-insensitive) OR the full matching Jira URL
 *   Anything else → `malformed-source-issue-url`. Self-hosted Jira is out of
 *   scope: only Atlassian Cloud `/browse` is recognized.
 */

import { ghPrCreateBody } from '@soma/process-shared/dev-tools/gh-argv.js';
import type { HandoffContext } from '../types';

export interface PrIssueGuardInput {
  toolName: string;
  toolInput: Record<string, unknown> | undefined;
  /**
   * REQUIRED. Caller resolves `session.handoffContext` via
   * `sessionRegistry.getSession(channel, threadTs)?.handoffContext` and
   * skips the guard entirely if undefined. The guard itself never
   * silently passes due to missing context — that decision is the
   * caller's, with structured logging.
   */
  handoffContext: HandoffContext;
}

export type PrIssueGuardReason =
  | 'no-issue-no-escape'
  | 'missing-closes-issue'
  | 'wrong-issue-number'
  | 'missing-jira-key'
  | 'wrong-jira-key'
  | 'missing-escape-marker'
  | 'malformed-source-issue-url'
  | 'unknown-tool-shape';

export interface PrIssueGuardResult {
  blocked: boolean;
  reason?: PrIssueGuardReason;
  message?: string;
}

/** The tool of a `github` MCP server, where the operator configured one. */
const PR_CREATE_MCP_TOOL = 'mcp__github__create_pull_request';

/** The dev-tools `gh` tool (input `{ args: string[] }`): its `pr create` is a PR creation. */
const DEV_TOOLS_GH_TOOL = 'mcp__dev-tools__gh';

/** True iff command contains the literal `gh pr create` invocation. */
function isPrCreateBashCommand(cmd: string): boolean {
  return /\bgh\s+pr\s+create\b/.test(cmd);
}

/**
 * Extract the substring of the bash command that follows the `--body` /
 * `-b` flag *within the `gh pr create` segment*.
 *
 * Two-step:
 *   1. Anchor to `\bgh\s+pr\s+create\b` so a stray `--body` in an unrelated
 *      earlier command (e.g., `echo "--body Closes #696" && gh pr create
 *      --body "x"`) is not used as the body source.
 *   2. Locate the first `--body` / `-b` flag in the tail and return
 *      everything after it.
 *
 * `--body-file` is **explicitly excluded** by the negative lookahead in the
 * flag regex. The file content is not visible to a static check, so without
 * exclusion `gh pr create --body-file body.md && echo "Closes #N"` would
 * false-pass when the marker appears in the chained tail. Per spec AD-6
 * "Out of scope: --body-file (file-backed body)". By returning null when
 * only --body-file is present (treating it as an unknown body), the caller
 * blocks with the appropriate missing-marker reason.
 *
 * Returns the WHOLE remainder of the tail when --body / -b is found (we
 * don't try to find the matching close quote — that requires shell
 * tokenization and is out of scope per spec AD-6). Marker check uses regex
 * which tolerates trailing tokens.
 *
 * Returns `null` when:
 *   - no `gh pr create` substring is present, OR
 *   - no `--body` / `-b` flag follows it (including --body-file alone).
 */
function extractBashBodyContent(cmd: string): string | null {
  const ghMatch = /\bgh\s+pr\s+create\b/.exec(cmd);
  if (!ghMatch) return null;
  const tail = cmd.slice(ghMatch.index + ghMatch[0].length);
  // Negative lookahead `(?!-)` after --body excludes --body-file (and any
  // future --body-* variant). Matches: --body, --body=, --body<space>,
  // -b, -b=, -b<space>. Does NOT match: --body-file, --body-file=, etc.
  const flagMatch = /(?:--body(?!-)|-b)(?:\s|=)/.exec(tail);
  if (!flagMatch) return null;
  return tail.slice(flagMatch.index + flagMatch[0].length);
}

/** Extract the issue number from a GitHub issue URL. */
function extractIssueNumber(url: string): number | null {
  const match = /\/issues\/(\d+)(?:[/?#]|$)/.exec(url);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Atlassian Cloud `/browse/<KEY>-<NUM>` recognizer (#885).
 *
 * Anchored at start: the source URL must BE a `/browse/...` URL, not contain
 * one. Self-hosted (`/jira/browse/...`) and board views with `selectedIssue=`
 * query params are explicitly NOT recognized — they would extract through a
 * looser regex but cause false-positive coverage of unintended URL shapes.
 *
 * Key shape `[A-Z][A-Z0-9_]*` matches Jira's canonical project-key
 * constraints (upper-case letter prefix, allowed letters/digits/underscore).
 * Lowercase keys (`PROJ-4217`) are NOT valid Jira keys and indicate a
 * producer bug — block with `malformed-source-issue-url`.
 */
const JIRA_SOURCE_URL_RE =
  /^https:\/\/[A-Za-z0-9][A-Za-z0-9-]*\.atlassian\.net\/browse\/([A-Z][A-Z0-9_]*-\d+)(?:[/?#]|$)/;

/** Extract the canonical Jira key from a `/browse/<KEY>-<NUM>` source URL. */
function extractJiraKey(url: string): string | null {
  const match = JIRA_SOURCE_URL_RE.exec(url);
  return match ? match[1] : null;
}

/**
 * Body-scan: any `Closes <KEY>` reference (case-insensitive). KEY here uses
 * a looser char class than the source-URL regex so a body like
 * `Closes PROJ-4217` (user-typed lowercase) is detected and compared against
 * the upper-cased source key. Returned via fresh RegExp because `g` flag
 * regexes carry mutable `lastIndex` state across calls.
 */
function jiraClosesKeyGlobal(): RegExp {
  return /\bcloses\s+([A-Za-z][A-Za-z0-9_]*-\d+)\b/gi;
}

/**
 * Body-scan: any Atlassian Cloud `/browse/<KEY>-<NUM>` URL, regardless of
 * surrounding context. Used for the "full URL in body" evidence path. Key
 * shape is the strict upper-case form to match real Atlassian URLs (user-typed
 * lowercase URLs won't satisfy this branch — use `Closes <KEY>` instead).
 */
function jiraUrlInBodyGlobal(): RegExp {
  return /https:\/\/[A-Za-z0-9][A-Za-z0-9-]*\.atlassian\.net\/browse\/([A-Z][A-Z0-9_]*-\d+)/g;
}

/**
 * Collect every Jira key referenced in the body (upper-cased for comparison).
 * Aggregates `Closes <KEY>` markers + bare Jira URLs. Bare key mentions
 * (e.g. `Related: PROJ-4217` without `Closes` and without a URL) are
 * deliberately NOT collected — false-pass risk per spec (#885 AD).
 */
function collectJiraKeysFromBody(body: string): string[] {
  const keys: string[] = [];
  for (const m of body.matchAll(jiraClosesKeyGlobal())) keys.push(m[1].toUpperCase());
  for (const m of body.matchAll(jiraUrlInBodyGlobal())) keys.push(m[1]);
  return keys;
}

/** Case-insensitive `Closes #N` (whitespace-tolerant). */
function makeClosesIssueRegex(issueNumber: number): RegExp {
  return new RegExp(`\\bcloses\\s+#${issueNumber}\\b`, 'i');
}

/** Any `Closes #<digits>` reference (used to distinguish missing vs wrong-number). */
const CLOSES_ANY_ISSUE = /\bcloses\s+#\d+\b/i;

/** Case-sensitive Case A escape marker. */
const CASE_A_ESCAPE_MARKER = /Case A escape/;

function formatBlockMessage(reason: PrIssueGuardReason, ctx: HandoffContext, toolName: string): string {
  const sourceIssueUrl = ctx.sourceIssueUrl ?? 'null';
  const issueNum = ctx.sourceIssueUrl ? extractIssueNumber(ctx.sourceIssueUrl) : null;
  const jiraKey = ctx.sourceIssueUrl ? extractJiraKey(ctx.sourceIssueUrl) : null;
  // Provider-aware reference shown in user-facing message.
  // GitHub → `Closes #N`; Jira → `Closes <KEY>`; unknown → `Closes <n>` fallback.
  const issueRef = issueNum !== null ? `Closes #${issueNum}` : jiraKey !== null ? `Closes ${jiraKey}` : 'Closes <n>';

  const header = `🚫 PR creation blocked: handoff session lacks linked-issue evidence.`;
  const toolLine = `Tool: ${toolName}`;
  const reasonLine = `Reason: ${reason}`;
  const ctxBlock = [
    'handoffContext:',
    `  sourceIssueUrl: ${sourceIssueUrl}`,
    `  escapeEligible: ${ctx.escapeEligible}`,
    `  issueRequiredByUser: ${ctx.issueRequiredByUser}`,
    `  chainId: ${ctx.chainId}`,
  ].join('\n');

  const causeAndFix = (() => {
    switch (reason) {
      case 'no-issue-no-escape':
        return [
          `Cause: this session was started via z handoff but has neither a source issue URL`,
          `nor a validated Case A escape eligible flag. Per \`zworkflow:using-z\` §Session Handoff`,
          `Protocol, PRs must close a linked issue.`,
          ``,
          `Fix:`,
          `  1. If this work belongs to an issue, restart the workflow from \`$z <issue_url>\`.`,
          `  2. If this is genuinely tier=tiny|small with no policy requirement, the handoff`,
          `     producer must emit \`## Escape Eligible: true\` (3-condition validated) AND`,
          `     the PR body must include \`Case A escape (tier=tiny|small, no issue by policy)\`.`,
        ].join('\n');
      case 'missing-closes-issue':
        return [
          `Cause: handoff session has \`sourceIssueUrl=${sourceIssueUrl}\` but the PR body does`,
          `not contain \`${issueRef}\`.`,
          ``,
          `Fix: include \`${issueRef}\` in the PR body. Use inline content (literal string or`,
          `heredoc) — shell variable indirection (\`--body "$VAR"\`) is not visible to the static check.`,
        ].join('\n');
      case 'wrong-issue-number':
        return [
          `Cause: PR body references a \`Closes #N\` that does not match this handoff's`,
          `\`sourceIssueUrl=${sourceIssueUrl}\` (expected \`${issueRef}\`).`,
          ``,
          `Fix: change the body to reference \`${issueRef}\`. If you intended a different issue,`,
          `restart the workflow from that issue with \`$z <issue_url>\`.`,
        ].join('\n');
      case 'missing-jira-key':
        return [
          `Cause: handoff session has \`sourceIssueUrl=${sourceIssueUrl}\` (Atlassian Cloud Jira)`,
          `but the PR body does not contain \`${issueRef}\` (case-insensitive) or the matching`,
          `Jira URL.`,
          ``,
          `Fix: include \`${issueRef}\` in the PR body, OR paste the full URL`,
          `\`${sourceIssueUrl}\`. Bare key mentions (e.g. \`Related: ${jiraKey ?? '<KEY>'}\`)`,
          `do not satisfy — accidental references would false-pass. Use inline content (literal`,
          `string or heredoc) — shell variable indirection (\`--body "$VAR"\`) is not visible to`,
          `the static check. GitHub closure markers (\`Closes #N\`) never satisfy a Jira source.`,
        ].join('\n');
      case 'wrong-jira-key':
        return [
          `Cause: PR body references a \`Closes <KEY>\` or Jira URL whose key does not match`,
          `this handoff's \`sourceIssueUrl=${sourceIssueUrl}\` (expected \`${issueRef}\`).`,
          ``,
          `Fix: change the body to reference \`${issueRef}\`. If you intended a different ticket,`,
          `restart the workflow from that ticket with \`$z <ticket_url>\`.`,
        ].join('\n');
      case 'missing-escape-marker':
        return [
          `Cause: handoff session has \`escapeEligible=true\` (Case A escape path) but the PR`,
          `body does not contain the required \`Case A escape\` marker.`,
          ``,
          `Fix: include \`Case A escape (tier=tiny|small, no issue by policy)\` in the PR body.`,
          `Use inline content (literal string or heredoc).`,
        ].join('\n');
      case 'malformed-source-issue-url':
        return [
          `Cause: handoff session has \`sourceIssueUrl=${sourceIssueUrl}\` but the URL does not`,
          `match the GitHub issue URL pattern \`/issues/<number>\`. This is a producer-side bug`,
          `in the handoff sentinel — the parser should have rejected it.`,
          ``,
          `Fix: report this to the handoff producer. The session cannot create a PR until the`,
          `handoff is re-emitted with a valid issue URL.`,
        ].join('\n');
      case 'unknown-tool-shape':
        return [
          `Cause: tool input did not have the expected shape (missing or non-string body field).`,
          `Cannot validate marker presence.`,
          ``,
          `Fix: ensure the tool call provides a string body field.`,
        ].join('\n');
    }
  })();

  return [header, '', toolLine, reasonLine, '', ctxBlock, '', causeAndFix].join('\n');
}

/**
 * Apply the PR-issue precondition to a single tool call.
 *
 * Tool detection:
 *   - `Bash` with command containing `gh pr create` → extract body from
 *     `--body` flag (after gh segment anchor)
 *   - `mcp__github__create_pull_request` → use structured `toolInput.body`
 *   - `mcp__dev-tools__gh` with a `pr create` argv → its `--body`, read by the
 *     parser of the argv check (`ghPrCreateBody`)
 *   - Any other tool / Bash command → `{ blocked: false }`
 *
 * Precedence (per spec AD-8):
 *   - `sourceIssueUrl !== null` wins → require `Closes #N`
 *   - else `escapeEligible === true` → require `Case A escape` marker
 *   - else → block (`no-issue-no-escape`)
 */
export function handlePrIssuePrecondition(input: PrIssueGuardInput): PrIssueGuardResult {
  const { toolName, toolInput, handoffContext: ctx } = input;

  // 1. Resolve body content per tool shape
  let bodyContent: string | null;

  if (toolName === 'Bash') {
    const cmd = typeof toolInput?.command === 'string' ? (toolInput.command as string) : null;
    if (cmd === null) {
      // Bash without a command field — fail-open (not a real PR-create attempt)
      return { blocked: false };
    }
    if (!isPrCreateBashCommand(cmd)) {
      return { blocked: false };
    }
    bodyContent = extractBashBodyContent(cmd);
    // `bodyContent === null` here means: gh pr create with no --body flag.
    // Treated as if body is empty — guard proceeds and will block on missing marker.
    if (bodyContent === null) bodyContent = '';
  } else if (toolName === PR_CREATE_MCP_TOOL) {
    const body = toolInput?.body;
    if (typeof body !== 'string') {
      return {
        blocked: true,
        reason: 'unknown-tool-shape',
        message: formatBlockMessage('unknown-tool-shape', ctx, toolName),
      };
    }
    bodyContent = body;
  } else if (toolName === DEV_TOOLS_GH_TOOL) {
    bodyContent = ghPrCreateBody(toolInput?.args);
    // null: some other gh command.
    if (bodyContent === null) return { blocked: false };
  } else {
    // Not a PR-creation tool
    return { blocked: false };
  }

  // 2. Apply precedence: sourceIssueUrl > escapeEligible > deny
  if (ctx.sourceIssueUrl !== null) {
    // Detect source provider: GitHub /issues/<n> OR Atlassian Cloud /browse/<KEY>-<N>.
    // Mutually exclusive — a URL cannot satisfy both patterns.
    const issueNum = extractIssueNumber(ctx.sourceIssueUrl);
    const jiraKey = extractJiraKey(ctx.sourceIssueUrl);

    if (issueNum !== null) {
      // GitHub path (unchanged behavior)
      const closesRegex = makeClosesIssueRegex(issueNum);
      if (closesRegex.test(bodyContent)) {
        return { blocked: false };
      }
      // Distinguish wrong-number vs missing-entirely for clearer messages.
      // Note: Jira-style `Closes PTN-N` against a GitHub source does NOT
      // match `CLOSES_ANY_ISSUE` (which requires `#<digits>`) — it falls
      // through to `missing-closes-issue`, preserving the existing semantic
      // that "no GitHub-style marker present" is distinct from "wrong number".
      if (CLOSES_ANY_ISSUE.test(bodyContent)) {
        return {
          blocked: true,
          reason: 'wrong-issue-number',
          message: formatBlockMessage('wrong-issue-number', ctx, toolName),
        };
      }
      return {
        blocked: true,
        reason: 'missing-closes-issue',
        message: formatBlockMessage('missing-closes-issue', ctx, toolName),
      };
    }

    if (jiraKey !== null) {
      // Jira path (#885)
      const expectedKey = jiraKey.toUpperCase();
      const referencedKeys = collectJiraKeysFromBody(bodyContent);
      if (referencedKeys.includes(expectedKey)) {
        return { blocked: false };
      }
      if (referencedKeys.length > 0) {
        // Some Jira-shaped marker/URL is present, but the key doesn't match.
        return {
          blocked: true,
          reason: 'wrong-jira-key',
          message: formatBlockMessage('wrong-jira-key', ctx, toolName),
        };
      }
      return {
        blocked: true,
        reason: 'missing-jira-key',
        message: formatBlockMessage('missing-jira-key', ctx, toolName),
      };
    }

    // Neither GitHub nor Atlassian Cloud Jira recognized → producer-side bug.
    return {
      blocked: true,
      reason: 'malformed-source-issue-url',
      message: formatBlockMessage('malformed-source-issue-url', ctx, toolName),
    };
  }

  // sourceIssueUrl === null
  if (ctx.escapeEligible === true) {
    if (CASE_A_ESCAPE_MARKER.test(bodyContent)) {
      return { blocked: false };
    }
    return {
      blocked: true,
      reason: 'missing-escape-marker',
      message: formatBlockMessage('missing-escape-marker', ctx, toolName),
    };
  }

  // Neither sourceIssueUrl nor escapeEligible → orphan PR forbidden
  return {
    blocked: true,
    reason: 'no-issue-no-escape',
    message: formatBlockMessage('no-issue-no-escape', ctx, toolName),
  };
}
