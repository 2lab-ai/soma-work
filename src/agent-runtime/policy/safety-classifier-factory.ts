/**
 * Production wiring for the auto-mode safety classifier (#auto-permission-mode).
 *
 * The classifier reuses the EXISTING unified one-shot model path —
 * `ClaudeHandler.dispatchOneShot` — the very same flow that workflow-dispatch
 * and the executive summary use to start a throwaway Claude conversation
 * (the same llmux auth, cheap dispatch model). It does NOT open any bespoke API
 * route. `claude-handler.ts` owns the `ClaudeHandler` instance and injects a
 * thin dispatch adapter here.
 *
 * Everything fails CLOSED to `ask`:
 *   • classifier disabled via env, or no dispatch wired → `StaticSafetyClassifier`.
 *   • dispatch throws / times out / returns unparseable output → `ask`.
 *
 * Ops switches:
 *   • `PERMISSION_AUTO_CLASSIFIER=off`            — force the static (always-ask) path.
 *   • `PERMISSION_AUTO_CLASSIFIER_MODEL=<id>`     — override the dispatch model.
 *   • `PERMISSION_AUTO_CLASSIFIER_TIMEOUT_MS=<n>` — override the per-call timeout.
 */

import type { EffortLevel } from '../../user-settings-store';
import { auxModelFor } from '../aux-model';
import {
  LlmSafetyClassifier,
  type SafetyChatFn,
  type SafetyClassifier,
  StaticSafetyClassifier,
} from './safety-classifier';

const DEFAULT_TIMEOUT_MS = 20_000;
/** Effort for the classifier when its tier names none (every provider but Grok). */
const CLASSIFIER_EFFORT: EffortLevel = 'medium';

/** System prompt for the dispatch one-shot — the guardian reviewer role. */
const SAFETY_SYSTEM_PROMPT = [
  'You are a SAFETY REVIEWER (guardian) for an autonomous coding agent.',
  'You receive one tool call that needs a decision before it runs, and you decide',
  'whether it is safe to AUTO-APPROVE or whether a human should be asked first.',
  'Be conservative: when in doubt, ask. A human who is asked sees your advice:',
  'what the call does, why it is risky, and whether you recommend approve or deny.',
  'Reply with STRICT JSON only, no prose, in the shape the message gives.',
].join(' ');

/**
 * Adapter over `ClaudeHandler.dispatchOneShot`. `userMessage` is the concrete
 * tool-call context (the classifier prompt); `systemPrompt` is the reviewer
 * role. Returns the model's raw text. Injected by `claude-handler.ts`.
 */
export type SafetyDispatchFn = (
  userMessage: string,
  systemPrompt: string,
  /** `tenantUserId` = the session user the call is made for: their llmux key meters it. */
  opts: { model?: string; effort?: EffortLevel; abortController?: AbortController; tenantUserId?: string },
) => Promise<string>;

/** Env-driven environment shape, injected for testability. */
export type SafetyClassifierEnv = Record<string, string | undefined>;

export interface BuildSafetyClassifierArgs {
  env?: SafetyClassifierEnv;
  /** The dispatch adapter. When omitted, the classifier fails closed to ask. */
  dispatch?: SafetyDispatchFn;
}

/**
 * Build the classifier from an env snapshot + a dispatch adapter. Pure: no
 * model call happens until `classify`.
 */
export function buildSafetyClassifier(args: BuildSafetyClassifierArgs = {}): SafetyClassifier {
  const env = args.env ?? process.env;
  if (!args.dispatch || (env.PERMISSION_AUTO_CLASSIFIER ?? '').toLowerCase() === 'off') {
    return new StaticSafetyClassifier();
  }
  const dispatch = args.dispatch;
  // Model precedence: ops env override > the `haiku` aux tier of the session's
  // current model (threaded per-call via opts.model; else the user's default):
  // Claude → `haiku`, Codex → `luna`, Grok → `grok` (`../aux-model.ts`). A cheap
  // model on the session's own provider — rules/permission.md: the default is a
  // cheap model, never the session model itself; and no hardcoded Claude model
  // in a GPT/Grok session (#model-call-unify).
  const envModel = env.PERMISSION_AUTO_CLASSIFIER_MODEL || undefined;
  const timeoutMs = Number(env.PERMISSION_AUTO_CLASSIFIER_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

  const chat: SafetyChatFn = (prompt, opts) => {
    const aux = auxModelFor('haiku', { mainModel: opts.model, userId: opts.tenantUserId });
    const base = {
      model: envModel || aux.model,
      // The tier's effort (Grok lowers effort instead of the model: low), else
      // medium — the dispatch one-shot's default. An env model override keeps
      // the call path's own default.
      ...(envModel ? {} : { effort: aux.effort ?? CLASSIFIER_EFFORT }),
      ...(opts.tenantUserId ? { tenantUserId: opts.tenantUserId } : {}),
    };
    // The caller's abort stops the one-shot dispatch itself, not only the caller's wait (review R1, astra P2).
    if (!opts.signal) return dispatch(prompt, SAFETY_SYSTEM_PROMPT, base);
    const abortController = new AbortController();
    const signal = opts.signal;
    const onAbort = () => abortController.abort(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return dispatch(prompt, SAFETY_SYSTEM_PROMPT, { ...base, abortController }).finally(() =>
      signal.removeEventListener('abort', onAbort),
    );
  };
  return new LlmSafetyClassifier(chat, { timeoutMs });
}
