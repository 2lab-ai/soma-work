/**
 * Canonical model profiles — the single answer to "what are this model's
 * context numbers?".
 *
 * Before this module the three numbers a session needs (effective context
 * window, SDK input hard-block limit, auto-compact trigger) were derived by
 * three independent regex chains in three
 * files: `resolveContextWindow` / `resolveAutoCompactTokens` in
 * `model-registry.ts` and the blocking-limit ladder in
 * `agent-runtime/claude-code/build-stream-options.ts`. They disagreed: a
 * `gpt-5.6-sol[1m]` session got a 1,000,000 window from the suffix rule but
 * the BARE family's 349,000 blocking limit from the regex ladder, so the SDK
 * refused input at 349k on a model the harness advertised as 1M.
 *
 * Resolution order (first match wins):
 *   1. exact canonical id in {@link POLICY_PROFILES} — declared policy, not a
 *      formula, so the requested thresholds are literals;
 *   2. the `[1m]` opt-in suffix — 1M window; `gpt-` bases use the shared 600k
 *      auto-compact default, while other bases inherit their family trigger;
 *   3. native-1M ids (fable-5) → 1M;
 *   4. the gpt-6 / gpt-5.6 families (llmux codex backend), newest
 *      generation first;
 *   5. the llmux model-catalog overlay, NON-claude groups only;
 *   6. the 200k fallback.
 *
 * Layering (must stay acyclic):
 *   model-catalog  ←  metrics/model-profile  ←  metrics/model-registry
 *                                           ←  build-stream-options
 *   metrics/model-refusal-rules (no imports)  ←  metrics/model-profile
 *                                            ←  deploy/main-env-bootstrap
 * This module must NOT import `user-settings-store` (which imports the
 * `[1m]` helpers below, via model-registry) nor `model-registry` itself.
 */

import { modelCatalog } from '../model-catalog';
import { type CatalogRow, findModelRefusal, ONE_M_SUFFIX_RE } from './model-refusal-rules';

/**
 * Everything a session needs to know about its model's context budget.
 *
 * Automatic compaction has ONE authority: the harness turn-end scheduler
 * (`session/compact-threshold-checker.ts#checkAndSchedulePendingCompact`),
 * which reads `autoCompactTokens` / `contextWindow` from here. The SDK's own
 * automatic compaction is switched off at the process boundary
 * (`DISABLE_AUTO_COMPACT=1`, see `build-stream-options.ts`) — it cannot be
 * calibrated per model, because the CLI clamps
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to its own window for the model (measured
 * on 2.1.321: `Jn` → `Math.min(ff(model), value)`, `ff` answered 200,000 for
 * every id it did not know; since 2.1.323 an unknown id is assumed to be 1M).
 * So `autoCompactTokens` is a HARNESS number and is never
 * exported to the SDK env.
 *
 * Every field is `readonly` and every returned object is frozen: callers share
 * one process-wide policy record, so a single in-place edit would rewrite the
 * numbers every other caller reads for the rest of the process.
 */
export interface ModelProfile {
  /** Canonical (trimmed, lowercased) model id this profile describes. */
  readonly modelId: string;
  /** Effective context window in tokens. */
  readonly contextWindow: number;
  /**
   * SDK input hard-block limit: `window − 20k output reserve − 3k safety`.
   * Always injected as `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE`, for every model:
   * where the pinned SDK sizes the id correctly this equals its own
   * computation, and where it does not it replaces the CLI's guess (a ~177k
   * hard block up to CLI 2.1.322, a 1M-sized one since 2.1.323) with the true
   * window's limit. No "is this id known to the SDK?" tier exists.
   */
  readonly sdkBlockingLimit: number;
  /**
   * Auto-compact trigger in tokens, consumed by the harness scheduler.
   * `undefined` = this model has no absolute default and keeps the per-user
   * percent threshold.
   */
  readonly autoCompactTokens?: number;
  /** Minimum gap a session threshold must keep below {@link sdkBlockingLimit}. */
  readonly compactHeadroom: number;
}

/** Fallback context window size when nothing else resolves. */
export const FALLBACK_CONTEXT_WINDOW = 200_000;

/** Output tokens the SDK reserves out of the window before hard-blocking input. */
const SDK_OUTPUT_RESERVE = 20_000;
/** Extra safety margin the SDK subtracts on top of the output reserve. */
const SDK_SAFETY_MARGIN = 3_000;

/** The SDK's own input hard-block formula, evaluated on a true window. */
export function sdkBlockingLimitFor(contextWindow: number): number {
  return contextWindow - SDK_OUTPUT_RESERVE - SDK_SAFETY_MARGIN;
}

/**
 * Gap every auto-compact threshold must keep below the blocking limit: the
 * compact turn resends the full history plus the summary prompt, so a trigger
 * flush with the limit would be refused before `/compact` ever ran.
 *
 * 9,000 is the tightest gap in the canonical table — gpt-5.6-sol (349,000
 * limit − 340,000 trigger) and gpt-6-astra (249,000 − 240,000) both sit
 * exactly on it — so it is the largest headroom under which every declared
 * default is still valid. The invariant is pinned by test. It is also why
 * gpt-6-astra's trigger is 240,000 and not the 245,000 a "≈90% of the
 * window" reading would give: 245,000 would be silently clamped to 240,000
 * by `safeMaxAutoCompactTokens` (session/autocompact-policy.ts), so the
 * declared constant would not be the number the session actually uses.
 */
export const DEFAULT_COMPACT_HEADROOM = 9_000;

/**
 * `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE` value for every 1M profile: the SDK
 * formula on a true 1,000,000-token window.
 */
export const ONE_M_SDK_BLOCKING_LIMIT = sdkBlockingLimitFor(1_000_000);

/** Shared auto-compact default for every GPT `[1m]` variant, including future models. */
const GPT_ONE_M_AUTO_COMPACT_TOKENS = 600_000;

/* ------------------------------------------------------------------ *
 * `[1m]` suffix — the 1M-context opt-in
 * ------------------------------------------------------------------ */

/**
 * Suffix marker for the 1M-context variant of a model id.
 * Convention: `{baseModelId}[1m]` enables the 1M beta context window.
 * The Claude Agent SDK (≥ 0.2.111) detects this suffix, strips it before the
 * API call, and injects the `context-1m-2025-08-07` beta header uniformly
 * across API-key and OAuth auth — so no runtime beta-header injection is needed.
 * Defined in `model-refusal-rules.ts` (which imports nothing, so the deploy
 * bootstrap can share it) and re-exported here for existing importers.
 */
export { ONE_M_SUFFIX_RE };

/** Returns true when `model` ends with the 1M suffix (case-insensitive). */
export function hasOneMSuffix(model: string): boolean {
  return ONE_M_SUFFIX_RE.test(model);
}

/** Strips the `[1m]` suffix from `model` if present. Case-insensitive. */
export function stripOneMSuffix(model: string): string {
  return model.replace(ONE_M_SUFFIX_RE, '');
}

/**
 * Models that serve a 1M context window on the BARE id — no `[1m]` suffix and
 * no `context-1m-2025-08-07` beta header.
 *
 * Fable 5 ships 1M as its native, generally-available context (Anthropic docs,
 * 2026-06-09), unlike opus where 1M is a beta opt-in gated behind the `[1m]`
 * suffix + beta header. So `claude-fable-5` must resolve to 1M directly; it has
 * no `[1m]` variant and must NOT go through the suffix/beta-header path.
 */
const NATIVE_ONE_M_RE = /fable-5/i;

/** Returns true when `model` serves 1M context on its bare id (no suffix). */
export function isNativeOneMModel(model: string): boolean {
  return NATIVE_ONE_M_RE.test(model);
}

/* ------------------------------------------------------------------ *
 * Thinking off
 * ------------------------------------------------------------------ */

/**
 * Models for which soma-work must not send `thinking: {type: 'disabled'}` (nor
 * `between_tools`): the API refuses both with a 400 "Thinking can't be
 * disabled" for Opus 5.6 and Sonnet 5.6 (Anthropic, "What's new in Sonnet 5.6",
 * 2026-12-21, and a raw `/v1/messages` measurement through llmux on 2026-12-22
 * that found Opus 5.6 the same; the migration advice is adaptive thinking at
 * `low` effort). Opus 5.5, Fable, Haiku and Sonnet 5.5 refuse a raw `disabled`
 * too, but the CLI translates the SDK's `disabled` for them, so they are left
 * as they were. Matched spellings, for each of `opus` and `sonnet`:
 * `claude-<family>-5-6` bare, `[1m]` or dated (`-YYYYMMDD`), the shorthands
 * `<family>-5-6` / `<family>-5-6[1m]`, and the bare `<family>` /
 * `<family>[1m]` — Claude Code >= 2.1.354 and llmux both resolve those aliases
 * to the 5.6 models. The digit lookahead keeps a different id such as
 * `claude-opus-5-60` out.
 */
const THINKING_ALWAYS_ON_RE = /^(?:(?:claude-)?(?:opus|sonnet)-5-6(?!\d)|(?:opus|sonnet)(?:\[1m\])?$)/i;

/** False when `model` refuses `thinking: {type: 'disabled'}`; an unknown or absent model can. */
export function canDisableThinking(model?: string): boolean {
  if (typeof model !== 'string') return true;
  return !THINKING_ALWAYS_ON_RE.test(model.trim());
}

/** What a call that wants thinking OFF sends for one model. */
export interface ThinkingOff {
  /** `disabled`, or — for a model that refuses it — adaptive thinking with nothing shown. */
  readonly thinking: { type: 'disabled' } | { type: 'adaptive'; display: 'omitted' };
  /** Effort to send when the caller chose none: `low` where thinking cannot be turned off. */
  readonly effort?: 'low';
}

/**
 * The thinking (and default effort) of a call that wants thinking off: every
 * place that turns thinking off — one-shot calls, the voice dialog, a user who
 * switched thinking off — asks this, so a model that refuses `disabled` gets
 * Anthropic's stand-in instead of a 400. Fresh objects on every call.
 */
export function thinkingOffFor(model?: string): ThinkingOff {
  return canDisableThinking(model)
    ? { thinking: { type: 'disabled' } }
    : { thinking: { type: 'adaptive', display: 'omitted' }, effort: 'low' };
}

/* ------------------------------------------------------------------ *
 * gpt-5.6 (llmux codex backend)
 * ------------------------------------------------------------------ */

/**
 * gpt-5.6 — OpenAI's 2026-07-09 release, served through llmux's codex
 * backend group (llmux routes `gpt-` prefixed ids to codex accounts; the SDK
 * subprocess talks to llmux exactly as it does for claude ids). The pinned
 * Agent SDK does not know these ids, so — like native-1M models — the harness
 * owns the context-window math. llmux ≥ 0.2.16 pins the upstream slug to
 * `gpt-5.6-sol` (the bare `gpt-5.6` id is rejected by the ChatGPT-account
 * codex backend). The regex matches the soma-work id AND the upstream-reported
 * slugs (`gpt-5.6-sol`, `gpt-5.6-terra`) so usage events that carry the
 * upstream name resolve to the same window.
 */
const GPT_5_6_RE = /gpt-5\.6/i;

/** Returns true when `model` is a gpt-5.6 family id (case-insensitive). */
export function isGpt56Model(model: string): boolean {
  return GPT_5_6_RE.test(model);
}

/**
 * gpt-5.6 context window: 372k — the official value from the openai/codex
 * model catalog (models-manager/models.json: context_window 372000 for
 * sol/terra/luna alike), cross-checked by probing the ChatGPT-account codex
 * backend on 2026-07-10 (369,755-token input accepted, ~380k rejected). The
 * official API window is 1.05M, but the codex backend clamps to the catalog
 * value — do NOT raise this without re-checking the catalog.
 */
export const GPT_5_6_CONTEXT_WINDOW = 372_000;

/**
 * Harness-side auto-compact trigger for gpt-5.6: fixed 340k tokens (~91% of
 * the 372k window, mirroring the retired gpt-5.5's 250k/275k ratio). The 32k
 * headroom matters: the compact turn itself resends the full history plus the
 * summary prompt, so the trigger must sit safely below the hard window.
 */
export const GPT_5_6_AUTO_COMPACT_TOKENS = 340_000;

/**
 * `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE` value injected for gpt-5.6. Without it
 * the CLI sizes the unknown id by its own guess: 200k (input refused at ~177k)
 * up to CLI 2.1.322, 1M (input let through past the 372k window) since 2.1.323.
 */
export const GPT_5_6_SDK_BLOCKING_LIMIT = sdkBlockingLimitFor(GPT_5_6_CONTEXT_WINDOW);

/**
 * gpt-6 — OpenAI's 2026-09-03 release, served through llmux's codex backend
 * group like the gpt-5.x ids: llmux forwards `gpt-6-astra` verbatim and
 * resolves the `astra` / `gpt-6` aliases to it (backend probe 2026-09-07).
 * Upstream, generation 6 also grew sol and luna tiers (llmux catalog,
 * 2026-09-22). soma-work declares only `gpt-6-astra` statically; the other
 * gen-6 tiers reach users through the llmux catalog overlay. Generations 6.1
 * (`gpt-6.1-sol`, `gpt-6.1-terra`), 6.2 (`gpt-6.2-sol`, `gpt-6.2-astra`) and
 * 6.3 (`gpt-6.3-astra`) are NOT matched here — each of their ids is a
 * declared POLICY_PROFILES row.
 *
 * The lookahead pins the pattern to the generation boundary: it matches
 * `gpt-6`, `gpt-6-astra` and `gpt-6-astra[1m]`, but NOT `gpt-60` or
 * `gpt-6.5` (a future generation must get its own block), and never
 * `gpt-5.6`.
 */
const GPT_6_RE = /gpt-6(?=-|\[|$)/i;

/** Returns true when `model` is a gpt-6 family id (case-insensitive). */
export function isGpt6Model(model: string): boolean {
  return GPT_6_RE.test(model);
}

/**
 * gpt-6 context window: 272k — the openai/codex model catalog value
 * (context_window 272000 for gpt-6-astra, gpt-6.2-astra and gpt-6.3-astra), the same class
 * as gpt-5.5's 272k input cap and NOT gpt-5.6's 372k. Do NOT raise this
 * without re-checking the catalog. (gpt-6.1-sol also sat at 272000 until the
 * catalog raised it to 500000 on 2026-11-17; it now has its own 500k row.)
 */
export const GPT_6_CONTEXT_WINDOW = 272_000;

/**
 * `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE` value for gpt-6: 249,000.
 */
export const GPT_6_SDK_BLOCKING_LIMIT = sdkBlockingLimitFor(GPT_6_CONTEXT_WINDOW);

/**
 * Harness-side auto-compact trigger for gpt-6: 240,000 — the largest value
 * this profile can actually compact at, i.e. exactly
 * `GPT_6_SDK_BLOCKING_LIMIT − DEFAULT_COMPACT_HEADROOM`. Derived, not
 * hand-picked: anything larger is clamped away by `safeMaxAutoCompactTokens`
 * and would make the constant a lie.
 */
export const GPT_6_AUTO_COMPACT_TOKENS = GPT_6_SDK_BLOCKING_LIMIT - DEFAULT_COMPACT_HEADROOM;

/* ------------------------------------------------------------------ *
 * Canonical policy overlay
 * ------------------------------------------------------------------ */

/**
 * Freeze a profile before it leaves this module.
 *
 * Profiles are flat records of primitives, so a shallow freeze is a deep
 * freeze. Freezing (rather than copy-on-read) is deliberate: a caller that
 * tries to "fix up" a profile in place gets a loud TypeError under strict mode
 * instead of a private copy that silently drifts from the policy.
 */
function freezeProfile(profile: ModelProfile): ModelProfile {
  return Object.freeze(profile);
}

/**
 * Exact-id policy. These numbers are OPERATOR POLICY, not a formula — the
 * requested auto-compact defaults (750k / 600k / 450k) are choices, so they
 * are declared literally and pinned by a literal-table test.
 *
 * `sdkBlockingLimit` is always the SDK formula on the declared window — there
 * is no "can the SDK size this id?" tier, because the builder injects the
 * override unconditionally (for `claude-opus-5` that means re-stating the
 * 177,000 the SDK would have computed anyway).
 *
 * Each record is frozen at construction — these are shared, process-lifetime
 * objects and `resolveModelProfile` hands the very same reference to every
 * caller.
 */
const POLICY_PROFILES: readonly ModelProfile[] = [
  {
    // Fable 5.2 (2026-11-09) — the `fable` shorthand target since 2026-11-10.
    // Same Claude 1M policy as the 5.1 row it supersedes.
    modelId: 'claude-fable-5-2[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    modelId: 'claude-fable-5-1[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    modelId: 'claude-fable-5[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Opus 5.6 `[1m]` (2026-12-21) — the `opus` shorthand target and
    // DEFAULT_MODEL since 2026-12-22. Same Claude 1M policy as the 5.5 row.
    // Bare `claude-opus-5-6` takes the 200k fallback (no row), like the other
    // bare Claude 5.x ids.
    modelId: 'claude-opus-5-6[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    modelId: 'claude-opus-5-5[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Sonnet 5.6 `[1m]` (2026-12-21) — the `sonnet` shorthand target since
    // 2026-12-22. Same Claude 1M policy as the 5.5 row; bare
    // `claude-sonnet-5-6` takes the 200k fallback.
    modelId: 'claude-sonnet-5-6[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Sonnet 5.5 `[1m]` — the `sonnet` shorthand target from 2026-11-10 to
    // 2026-12-22. Same Claude 1M policy as fable / opus (750k). Bare
    // `claude-sonnet-5-5` keeps the 200k fallback, the same product contract
    // as bare sonnet 4.6.
    modelId: 'claude-sonnet-5-5[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Haiku 5.5 `[1m]` — the `haiku` shorthand target since 2026-11-10
    // (Anthropic: native 1M context, 128k output). Same Claude 1M policy.
    modelId: 'claude-haiku-5-5[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Sonnet's 1M opt-in — same Claude 1M policy as fable / opus (750k).
    modelId: 'claude-sonnet-4-6[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    modelId: 'claude-opus-5[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: 750_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare opus-5-5 keeps the same 200k opt-in contract as bare opus-5.
    modelId: 'claude-opus-5-5',
    contextWindow: FALLBACK_CONTEXT_WINDOW,
    sdkBlockingLimit: sdkBlockingLimitFor(FALLBACK_CONTEXT_WINDOW),
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare opus-5 keeps the 200k opt-in contract: 1M is reached only through
    // the `[1m]` variant, so there is no 750k default here.
    modelId: 'claude-opus-5',
    contextWindow: FALLBACK_CONTEXT_WINDOW,
    sdkBlockingLimit: sdkBlockingLimitFor(FALLBACK_CONTEXT_WINDOW),
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    modelId: 'gpt-5.6-sol[1m]',
    contextWindow: 1_000_000,
    sdkBlockingLimit: ONE_M_SDK_BLOCKING_LIMIT,
    autoCompactTokens: GPT_ONE_M_AUTO_COMPACT_TOKENS,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    modelId: 'gpt-5.6-sol',
    contextWindow: GPT_5_6_CONTEXT_WINDOW,
    sdkBlockingLimit: GPT_5_6_SDK_BLOCKING_LIMIT,
    autoCompactTokens: GPT_5_6_AUTO_COMPACT_TOKENS,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare Astra keeps its 272k window and 240k auto-compact trigger.
    // The `[1m]` variant uses the shared GPT 1M policy in the suffix branch.
    modelId: 'gpt-6-astra',
    contextWindow: GPT_6_CONTEXT_WINDOW,
    sdkBlockingLimit: GPT_6_SDK_BLOCKING_LIMIT,
    autoCompactTokens: GPT_6_AUTO_COMPACT_TOKENS,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare gpt-6.1-sol: 500k since 2026-11-17, when the openai/codex
    // models.json raised its context_window from 272000 to 500000 (commit
    // 6c0cee5; the Codex models page: "GPT-6.1 Sol uses a default context
    // window of 500,000 tokens"). Until then it carried Astra's 272k / 249k /
    // 240k. Same numbers as the gpt-6.1-terra row below (477k block, 450k
    // auto-compact — see there for why 450k). This row is what sizes it —
    // GPT_6_RE does not match `gpt-6.1-*`. The `[1m]` variant (the `gpt-6.1`
    // shorthand target) uses the shared GPT 1M policy in the suffix branch.
    modelId: 'gpt-6.1-sol',
    contextWindow: 500_000,
    sdkBlockingLimit: sdkBlockingLimitFor(500_000),
    autoCompactTokens: 450_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare gpt-6.1-terra: 500k — the openai/codex models.json context_window
    // (NOT the 272k of gpt-6-astra / gpt-6.2-astra). GPT_6_RE does not match
    // `gpt-6.1-*`, so without this row the bare id would fall to the catalog
    // window or the 200k fallback. Numbers follow the one other declared
    // 500k row, grok-4.6: the SDK formula gives a 477k blocking limit, and
    // the trigger is the operator's ≈90%-of-window choice, 450k — the same
    // ratio gpt-5.5 (250k/275k) and gpt-5.6-sol (340k/372k) use. The gen-6
    // rule "trigger = blocking limit − headroom" (240k for 272k) exists only
    // because ≈90% of 272k (245k) would be clamped by
    // safeMaxAutoCompactTokens; at 500k the cap is 468k, so 450k is reachable
    // and keeps 27k between the trigger and the hard block for the compact
    // turn. The `[1m]` variant (the `terra` shorthand target) uses the shared
    // GPT 1M policy in the suffix branch.
    modelId: 'gpt-6.1-terra',
    contextWindow: 500_000,
    sdkBlockingLimit: sdkBlockingLimitFor(500_000),
    autoCompactTokens: 450_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare gpt-6.2-sol (2026-11-17): 500k — the openai/codex models.json
    // context_window. Same numbers as gpt-6.1-terra (477k block, 450k
    // auto-compact). GPT_6_RE does not match `gpt-6.2-*`, so without this row
    // the bare id would fall to the catalog window or the 200k fallback. The
    // `[1m]` variant (the `sol` / `gpt-6.2` shorthand target) uses the shared
    // GPT 1M policy in the suffix branch.
    modelId: 'gpt-6.2-sol',
    contextWindow: 500_000,
    sdkBlockingLimit: sdkBlockingLimitFor(500_000),
    autoCompactTokens: 450_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare gpt-6.2-astra (2026-11-17): 272k — the openai/codex models.json
    // context_window, the same as gpt-6-astra, so the same gen-6 numbers
    // (249k block, 240k auto-compact). Declared because GPT_6_RE does not
    // match `gpt-6.2-*`. The `[1m]` variant (the `astra` shorthand target
    // until 2026-12-13) uses the shared GPT 1M policy in the suffix branch.
    modelId: 'gpt-6.2-astra',
    contextWindow: GPT_6_CONTEXT_WINDOW,
    sdkBlockingLimit: GPT_6_SDK_BLOCKING_LIMIT,
    autoCompactTokens: GPT_6_AUTO_COMPACT_TOKENS,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Bare gpt-6.3-astra (2026-12-11): 272k — the openai/codex models.json
    // context_window (219674a), the same as gpt-6.2-astra, so the same gen-6
    // numbers (249k block, 240k auto-compact). Declared because GPT_6_RE
    // does not match `gpt-6.3-*`. The `[1m]` variant (the `astra` /
    // `gpt-6.3` shorthand target) uses the shared GPT 1M policy in the
    // suffix branch.
    modelId: 'gpt-6.3-astra',
    contextWindow: GPT_6_CONTEXT_WINDOW,
    sdkBlockingLimit: GPT_6_SDK_BLOCKING_LIMIT,
    autoCompactTokens: GPT_6_AUTO_COMPACT_TOKENS,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // grok-4.7 — the representative grok since 2026-11-10 (llmux pin since
    // 2026-09-23). xAI's window is 500,000 (docs.x.ai model page and the live
    // cli-chat-proxy /v1/models upper context_windows entry), the same as
    // 4.6, so the same declared numbers: 477k block, 450k auto-compact.
    // Declared so a cold start with no catalog snapshot keeps them.
    modelId: 'grok-4.7',
    contextWindow: 500_000,
    sdkBlockingLimit: sdkBlockingLimitFor(500_000),
    autoCompactTokens: 450_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
  {
    // Declared, not catalog-derived: a cold start with no catalog snapshot
    // must not downgrade grok-4.6 to the 200k fallback.
    modelId: 'grok-4.6',
    contextWindow: 500_000,
    sdkBlockingLimit: sdkBlockingLimitFor(500_000),
    autoCompactTokens: 450_000,
    compactHeadroom: DEFAULT_COMPACT_HEADROOM,
  },
].map(freezeProfile);

const POLICY_BY_ID = new Map(POLICY_PROFILES.map((p) => [p.modelId, p]));

/** Every model id covered by the exact-id policy overlay. */
export const CANONICAL_MODEL_IDS: readonly string[] = Object.freeze(POLICY_PROFILES.map((p) => p.modelId));

/**
 * An input this module recognizes as a canonical model id.
 *
 * There is no `normalizedFrom` / rewrite channel: the only compatibility cases
 * this module has — grok `[1m]`, retired ids and gemini models — are REFUSED
 * rather than rewritten (the rules live in `model-refusal-rules.ts`). A field
 * that is always `undefined` would just invite callers to build a "we quietly
 * changed your model" path.
 */
export interface ModelInputAccepted {
  /** The canonical model id to store in session/user state. */
  modelId: string;
}

/** An input that must be refused outright, with the id the user probably meant. */
export interface ModelInputRejected {
  /** User-facing explanation — why this spelling cannot be routed at all. */
  rejectedReason: string;
  /** The canonical id to offer instead. */
  suggestedModel: string;
}

export type ModelInputCompatibility = ModelInputAccepted | ModelInputRejected;

/** Narrow a compatibility result to the rejection branch. */
export function isRejectedModelInput(result: ModelInputCompatibility): result is ModelInputRejected {
  return 'rejectedReason' in result;
}

/** The live llmux catalog overlay, as the shared refusal rules see it (id or alias → row). */
function resolveCatalogRow(key: string): CatalogRow | null {
  const id = modelCatalog.resolveInput(key);
  return id ? { id, group: modelCatalog.getGroupFor(id) } : null;
}

/**
 * Resolve a raw model input against the canonical set.
 *
 * Three outcomes:
 *   • an accepted canonical id — exactly `{ modelId }`, never a rewrite;
 *   • a rejection carrying the id the user should use instead;
 *   • `null` — no opinion, the caller falls through to its own alias /
 *     allow-list resolution.
 *
 * This function never invents a model.
 */
export function resolveModelInputCompatibility(input: string): ModelInputCompatibility | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  const key = trimmed.toLowerCase();

  const refusal = findModelRefusal(trimmed, resolveCatalogRow);
  if (refusal) return { rejectedReason: refusal.rejectedReason, suggestedModel: refusal.suggestedModel };

  const canonical = POLICY_BY_ID.get(key);
  if (canonical) return { modelId: canonical.modelId };

  return null;
}

/** Context window advertised by the llmux catalog for NON-claude groups only. */
function catalogWindowFor(modelId: string): number | undefined {
  const group = modelCatalog.getGroupFor(modelId);
  if (!group || group === 'claude') return undefined;
  const window = modelCatalog.getContextWindowFor(modelId);
  return typeof window === 'number' && window > 0 ? window : undefined;
}

/** Family-level auto-compact default for an id outside the policy overlay. */
function familyAutoCompactTokens(modelId: string): number | undefined {
  if (isGpt6Model(modelId)) return GPT_6_AUTO_COMPACT_TOKENS;
  if (isGpt56Model(modelId)) return GPT_5_6_AUTO_COMPACT_TOKENS;
  return undefined;
}

/**
 * Resolve the canonical profile for `modelId`.
 *
 * Total function: an unknown, empty, or missing id resolves to the 200k
 * SDK-managed fallback rather than throwing, because every caller sits on a
 * hot path (stream executor, threshold checker, options builder) that must
 * always have a denominator.
 */
export function resolveModelProfile(modelId?: string): ModelProfile {
  const id = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';

  const policy = POLICY_BY_ID.get(id);
  if (policy) return policy;

  const derived = (contextWindow: number, autoCompactTokens?: number): ModelProfile =>
    freezeProfile({
      modelId: id,
      contextWindow,
      sdkBlockingLimit: sdkBlockingLimitFor(contextWindow),
      ...(autoCompactTokens !== undefined ? { autoCompactTokens } : {}),
      compactHeadroom: DEFAULT_COMPACT_HEADROOM,
    });

  if (id.length === 0) return derived(FALLBACK_CONTEXT_WINDOW);

  // `[1m]` opt-in: the window is 1M, so the blocking limit is the 1M one —
  // inheriting the BARE family's smaller limit is the bug this module kills.
  if (hasOneMSuffix(id)) {
    const base = stripOneMSuffix(id);
    return derived(1_000_000, base.startsWith('gpt-') ? GPT_ONE_M_AUTO_COMPACT_TOKENS : familyAutoCompactTokens(base));
  }

  if (isNativeOneMModel(id)) return derived(1_000_000);
  if (isGpt6Model(id)) return derived(GPT_6_CONTEXT_WINDOW, GPT_6_AUTO_COMPACT_TOKENS);
  if (isGpt56Model(id)) return derived(GPT_5_6_CONTEXT_WINDOW, GPT_5_6_AUTO_COMPACT_TOKENS);

  const catalogWindow = catalogWindowFor(id);
  if (catalogWindow !== undefined) return derived(catalogWindow);

  // 200k fallback — and for bare claude ids that is a PRODUCT decision, not a
  // gap. Notably `claude-sonnet-4-6`: the pinned SDK may size it at 1M
  // (cli.js `XV8`, gated on the account-level `coral_reef_sonnet` experiment
  // we neither control nor observe), but the harness advertises, meters and
  // schedules compaction against 200k, and the universal 177,000 blocking-limit
  // injection makes the SDK agree. 1M is reached ONLY through the explicit
  // `[1m]` profile — same contract as opus.
  return derived(FALLBACK_CONTEXT_WINDOW);
}
