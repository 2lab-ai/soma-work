/**
 * Safe-stop on dispatch failure (#698).
 *
 * Pure helper functions + error class used by `src/slack/pipeline/session-initializer.ts`
 * and `src/slack-handler.ts`: a session that was told which workflow to run and
 * cannot enter it stops with a message instead of running another one.
 *
 * Spec: docs/archive/features/dispatch-safe-stop/spec.md (v3)
 * Trace: docs/archive/features/dispatch-safe-stop/trace.md (v3)
 *
 * Pattern parity:
 *   - `HandoffAbortError` (#695): structural failure at handoff entry; terminates.
 *   - `HandoffBudgetExhaustedError` (#697): soft ceiling; session stays alive.
 *   - `DispatchAbortError` (#698): structural failure at dispatch pipeline;
 *     terminates (hard stop, same as #695).
 */

export type WorkflowType =
  | 'onboarding'
  | 'jira-executive-summary'
  | 'jira-brainstorming'
  | 'jira-planning'
  | 'jira-create-pr'
  | 'pr-review'
  | 'pr-fix-and-update'
  | 'pr-docs-confluence'
  | 'deploy'
  | 'default'
  | 'z-plan-to-work'
  | 'z-epic-update';

export interface HandoffContext {
  handoffKind: 'plan-to-work' | 'work-complete';
  sourceIssueUrl: string | null;
  escapeEligible: boolean;
  tier: 'tiny' | 'small' | 'medium' | 'large' | 'xlarge' | null;
  issueRequiredByUser: boolean;
  parentEpicUrl: string | null;
  chainId: string;
  hopBudget: number;
}

export interface DispatchAbortContext {
  /** The workflow the session was to enter. */
  workflow: WorkflowType;
  detail: string; // human-readable error message
  handoffContext: HandoffContext | undefined; // from session.handoffContext
}

/**
 * Format the user-facing Slack message for a DispatchAbortError.
 *
 * Mirrors the tone/structure of the #695 `HandoffAbortError` and #697
 * `formatBudgetExhaustedMessage` patterns.
 */
export function formatDispatchAbortMessage(ctx: DispatchAbortContext): string {
  const sourceIssueUrl = ctx.handoffContext?.sourceIssueUrl ?? 'N/A';
  const parentEpicUrl = ctx.handoffContext?.parentEpicUrl ?? 'N/A';
  const chainId = ctx.handoffContext?.chainId ?? 'N/A — direct session';

  return [
    '🚫 Dispatch 실패 — safe-stop (host-enforced, #698)',
    '',
    '세션이 특정 workflow로 진입하려 했지만 dispatch가 실패했습니다.',
    'Default workflow로 드리프트하지 않고 명시적으로 중단합니다.',
    '',
    `Workflow: \`${ctx.workflow}\``,
    `Reason: \`transition-failed\` — ${ctx.detail}`,
    `Issue: ${sourceIssueUrl}`,
    `Epic: ${parentEpicUrl}`,
    `Chain: ${chainId}`,
    '',
    '원인: Forced workflow 전환이 실패했습니다 — 세션이 이미 다른 workflow로 전환됐거나 (race loss) 세션이 사라졌습니다.',
    '수동 재시도: `$z <issue-url>` (새 세션, 예산 리셋)',
  ].join('\n');
}

/**
 * Thrown by `session-initializer` when a session could not enter the workflow
 * it was told to run (`forceWorkflow`). Caught at slack-handler outer try/catch
 * alongside `HandoffAbortError` (#695) and `HandoffBudgetExhaustedError` (#697) —
 * posts formatted Slack message via `formatDispatchAbortMessage`, logs warn,
 * and calls `terminateSession` (hard stop; the failure is structural,
 * not a soft ceiling like #697 budget).
 */
export class DispatchAbortError extends Error {
  public readonly name = 'DispatchAbortError';

  constructor(
    public readonly detail: string,
    public readonly workflow: WorkflowType,
    public readonly handoffContext: HandoffContext | undefined,
  ) {
    super(`Dispatch failed (workflow=${workflow}): ${detail}`);
  }
}
