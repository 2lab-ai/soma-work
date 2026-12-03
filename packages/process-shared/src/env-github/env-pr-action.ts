/**
 * Approve or merge one PR as an environment user (.prd/44 §1.4) — the write half of server-tools `gh_pr`, shared with
 * the dev-tools `gh` account path. It runs only under the environment's conditions, at the head SHA the caller passes,
 * for the person the bot names; each write is recorded in the audit ledger before it runs and again with its outcome.
 * The two callers differ only in the ledger's `tool` value (`auditTool`) and the tool name an error without a message
 * of its own carries (`label`).
 */

import { appendAudit } from './env-audit.js';
import {
  allowedRepo,
  approvalProblem,
  approve,
  type EnvGithubConfig,
  type Fetch,
  GithubError,
  headSha,
  merge,
  mergeProblem,
  OutcomeUnknownError,
  prNumber,
  prState,
} from './env-github.js';

/** The write and its PR as the caller has them; each value is checked here, in `gh_pr`'s order. */
export interface EnvPrOp {
  op: 'approve' | 'merge';
  repo: unknown;
  pr: unknown;
  sha: unknown;
  /** A merge's method; anything but a string is the default, `merge`. */
  method?: unknown;
}

export interface EnvPrActionRequest {
  /** The environment: its server name, its environment user (for the ledger) and its checked `github` section. */
  env: { name: string; envUser?: string; github: EnvGithubConfig };
  op: EnvPrOp;
  fetch: Fetch;
  /** The ledger's `tool` value: `gh_pr`, `dev-tools.gh`. */
  auditTool: string;
  /** The tool name in an error that has no message of its own (`<label> failed on <server>`). */
  label: string;
  /** The person the session runs for (`SOMA_REQUESTER`); a write without one is refused. */
  requester: string | undefined;
  /** The audit ledger's directory (`SOMA_AUDIT_DIR`); a write whose intent cannot be recorded does not run. */
  auditDir: string | undefined;
  /** An approval's review text; anything but a non-blank string is the default. */
  body?: unknown;
}

/**
 * Runs the approve or merge and returns what was done. Throws an `Error` whose message is one this module or
 * `env-github` wrote — never a token, never a raw response.
 */
export async function runEnvPrAction(request: EnvPrActionRequest): Promise<string> {
  const { env, op, auditTool, label, requester, auditDir } = request;
  const fetchImpl = request.fetch;
  const action = op.op;
  try {
    const repo = allowedRepo(env.github, op.repo);
    const number = prNumber(op.pr);
    const state = await prState(fetchImpl, env.github, repo, number);

    const done = action === 'approve' ? 'approved' : 'merged';
    const sha = headSha(op.sha);
    const method = action === 'merge' ? (typeof op.method === 'string' ? op.method : 'merge') : undefined;
    const problem =
      action === 'approve'
        ? approvalProblem(env.github, state, sha)
        : mergeProblem(env.github, state, sha, method ?? 'merge');
    if (problem) throw new GithubError(`not ${done}: ${problem}`);
    if (!requester) throw new GithubError(`not ${done}: the session has no requester to record`);

    const audit = {
      server: env.name,
      ...(env.envUser ? { envUser: env.envUser } : {}),
      requester,
      tool: auditTool,
      action,
    };
    const detail = { repo, pr: number, sha, base: state.base, ...(method ? { method } : {}) };
    try {
      appendAudit(auditDir, { ...audit, phase: 'intent', detail });
    } catch (err) {
      throw new GithubError(`not ${done}: ${(err as Error).message}`);
    }

    let result: string;
    try {
      if (action === 'approve') {
        const body =
          typeof request.body === 'string' && request.body.trim() !== ''
            ? request.body
            : 'Approved by environment user.';
        await approve(fetchImpl, env.github, repo, number, sha, state.base, body);
        result = `approved ${repo}#${number} at ${sha}`;
      } else {
        const merged = await merge(fetchImpl, env.github, repo, number, sha, state.base, method ?? 'merge');
        result = `merged ${repo}#${number} at ${sha} as ${merged}`;
      }
    } catch (err) {
      // No answer and no way to look it up: the write may have been made. Say so, and record it as such.
      const unknown = err instanceof OutcomeUnknownError;
      const reason = err instanceof GithubError ? err.message : `${label} failed on ${env.name}`;
      const message = unknown ? `${action}: the outcome is unknown — ${reason}` : reason;
      try {
        appendAudit(auditDir, {
          ...audit,
          phase: unknown ? 'unknown' : 'failed',
          detail: { ...detail, error: message },
        });
      } catch (auditErr) {
        throw new GithubError(
          `${message}; the audit ledger could not record the failure (${(auditErr as Error).message})`,
        );
      }
      throw new GithubError(message);
    }
    try {
      appendAudit(auditDir, { ...audit, phase: 'done', detail: { ...detail, result } });
    } catch (err) {
      throw new GithubError(
        `${result}, but the audit ledger could not record it (${(err as Error).message}). It was made: do not retry.`,
      );
    }
    return result;
  } catch (err) {
    // Only messages this module wrote: never a token, never a raw response.
    if (err instanceof GithubError) throw new Error(err.message);
    throw new Error(`${label} failed on ${env.name}`);
  }
}
