import { atomicWriteJson } from '@soma/common/atomic-json';
import { type DisplayLang, displayLangOf } from '@soma/common/i18n';
import { DEFAULT_LOG_VERBOSITY, getVerbosityFlags, type LogVerbosity, VERBOSITY_NAMES } from '@soma/slack/output-flags';
import fs from 'fs';
import path from 'path';
import { EFFORT_LEVELS, type EffortLevel } from 'soma-lib';
import { isPermissionMode, type PermissionMode, resolvePermissionMode } from './agent-runtime/policy/permission-mode';
import { DATA_DIR as ENV_DATA_DIR } from './env-paths';
import { Logger } from './logger.js';
import { isRejectedModelInput, resolveModelInputCompatibility } from './metrics/model-registry';
import { modelCatalog } from './model-catalog';
import { createPromptInvalidator } from './prompt-cache-invalidation';
import { maskUrl } from './turn-notifier.js';
import { type DashboardLayoutDoc, normalizeLayoutDoc } from './view-layout';

const logger = new Logger('UserSettingsStore');

// Settings feed the system prompt (persona, model, verbosity, effort, etc.)
// so mutations need to drop cached systemPrompt snapshots. Wired at startup
// in `src/index.ts`; shared helper handles the null-safe + error-swallow
// contract.
const invalidator = createPromptInvalidator(logger, 'Settings');
export const setSettingsPromptInvalidationHook = invalidator.setHook;
const fireSettingsInvalidate = invalidator.fire;

// Available models — the user-facing allow-list.
//
// Contract:
//   - The 9 bare claude entries are the historical lineup and MUST NOT be
//     removed. (Opus 5 added 2026-08-26; Fable 5 added 2026-06-09; 4.8 added
//     2026-05-28; 4.7/4.6 retained as user-selectable.)
//   - `gpt-5.5` (added 2026-07-06) was RETIRED from selection on 2026-11-19
//     (owner instruction): the ChatGPT-account Codex backend has rejected it
//     since 2026-10-14 ("The 'gpt-5.5' model is not supported when using
//     Codex with a ChatGPT account.", llmux probe 2026-11-18;
//     2lab-ai/llmux#309). It is the one deliberate exception to the #656
//     rule below. A stored `gpt-5.5` default or session model coerces to
//     DEFAULT_MODEL, and typed input is refused with a suggestion
//     (metrics/model-profile.ts RETIRED_MODEL_INPUTS). Its price row stays in
//     metrics/model-registry.ts so past usage keeps its cost.
//   - The gpt-5.6 family (added 2026-07-10) rides the llmux codex backend
//     group (llmux routes `gpt-` prefixed ids to codex accounts, so the SDK
//     subprocess dispatches it exactly like a claude id) as REAL tier ids —
//     there is no bare `gpt-5.6` model (per the openai/codex catalog and the
//     codex backend, which rejects the bare id): `gpt-5.6-sol` (flagship, the
//     `gpt` alias target — it was DEFAULT_MODEL from 2026-07-10 to 2026-11-19;
//     catalog default effort low), `gpt-5.6-terra` (mid tier, half of sol's
//     price; default effort medium), `gpt-5.6-luna` (budget tier; default
//     effort medium — the ChatGPT-account backend returned "Model not
//     found" on 2026-07-10 probes, likely rollout-gated; it is
//     catalog-listed and llmux passes it through, so it activates
//     upstream-side). All three: 372k context
//     window (official catalog value, probe-consistent — 369,755-token
//     input accepted, ~380k rejected; up from gpt-5.5's 272k input cap);
//     harness auto-compacts at 340k (metrics/model-registry.ts GPT_5_6_*);
//     efforts low..xhigh plus max/ultra (llmux forwards output_config
//     effort per request). llmux ≥ preview-2026-07-10-0206 forwards the
//     tier slugs verbatim.
//   - `gpt-6-astra` (added 2026-09-07) is OpenAI's 2026-09-03 release and
//     rides the same llmux codex passthrough as the gpt-5.x ids (llmux
//     forwards the slug verbatim; the codex backend accepted it on a
//     2026-09-07 probe). 272k context window (openai/codex catalog value —
//     the same class as gpt-5.5's 272k input cap, NOT gpt-5.6's 372k);
//     efforts low/medium/high/xhigh/max/ultra, catalog default effort low.
//     It is the only gpt-6 tier declared statically here — upstream,
//     generation 6 also grew sol and luna tiers (llmux catalog, 2026-09-22),
//     which reach users through the llmux catalog overlay. It is a
//     declared row in metrics/model-profile.ts: 249k blocking limit, 240k
//     auto-compact (= limit − DEFAULT_COMPACT_HEADROOM). The `[1m]` opt-in
//     variant ships alongside the bare id (same wire contract as
//     `gpt-5.6-sol[1m]` — soma-work/SDK sends the `[1m]`-annotated id to
//     llmux, and llmux's codex provider strips the trailing `[1m]` before
//     forwarding to the upstream codex backend as the bare slug, per
//     llmux src/provider/codex.rs CLIENT_CONTEXT_SUFFIX; SDK-side window
//     becomes 1M / blocking limit 977k, with the shared GPT `[1m]` 600k
//     auto-compact default — no separate POLICY_PROFILES row). Both spellings are
//     user-SELECTABLE but neither is the default (the `gpt` alias is
//     intentionally NOT bumped and stays on `gpt-5.6-sol`), and the
//     `gpt-6`/`gpt6` shorthand aliases point at the `[1m]` variant so a user
//     typing the shorthand does not silently get a fifth of the window they
//     meant. (`astra`
//     followed the newest astra to gpt-6.2-astra on 2026-11-18 and to
//     gpt-6.3-astra on 2026-12-13.)
//   - `gpt-6.1-sol` (added 2026-10-14) rides the same llmux codex passthrough
//     (llmux forwards the slug verbatim). It was the `sol` shorthand target
//     from 2026-10-14 until gpt-6.2-sol replaced it on 2026-11-18. Its
//     openai/codex catalog context_window was 272k until 2026-11-17, when
//     the catalog raised it to 500,000 (openai/codex models.json 6c0cee5);
//     it is a declared row in metrics/model-profile.ts with the same 500k
//     numbers as gpt-6.1-terra (477k blocking limit, 450k auto-compact). The
//     `[1m]` opt-in variant ships alongside it under the shared GPT `[1m]`
//     policy (1M window, 977k blocking limit, 600k auto-compact). The
//     `gpt-6.1` generation shorthand still points at the `[1m]` variant.
//   - `gpt-6.1-terra` (added 2026-11-10) is generation 6.1's mid tier (OpenAI
//     release 2026-10-26) and rides the same llmux codex passthrough (llmux
//     moved its own `terra` alias to it on 2026-11-10). Unlike sol and astra
//     its openai/codex catalog context_window is 500,000, so it is a declared
//     row in metrics/model-profile.ts with the grok-4.6 numbers for that
//     window (477k blocking limit, 450k auto-compact). The `[1m]` opt-in
//     variant ships alongside it under the shared GPT `[1m]` policy. The
//     `terra` / `terra[1m]` shorthands point at the `[1m]` variant;
//     `gpt-5.6-terra` stays selectable by its literal id.
//   - `gpt-6.2-sol` and `gpt-6.2-astra` (added 2026-11-18; OpenAI release
//     2026-11-17) are generation 6.2's two tiers and ride the same llmux
//     codex passthrough (llmux moved its own `sol` alias to gpt-6.2-sol and
//     its `astra` alias to gpt-6.2-astra[1m] on 2026-11-18). Their
//     openai/codex catalog context_windows are 500,000 (sol) and 272,000
//     (astra), so each is a declared row in metrics/model-profile.ts: sol
//     with the gpt-6.1-terra numbers (477k blocking limit, 450k
//     auto-compact), astra with the gpt-6-astra numbers (249k / 240k). Both
//     `[1m]` opt-in variants ship alongside under the shared GPT `[1m]`
//     policy. The `sol` / `sol[1m]` / `gpt-6.2` shorthands point at
//     `gpt-6.2-sol[1m]`; `astra` / `astra[1m]` pointed at
//     `gpt-6.2-astra[1m]` until gpt-6.3-astra replaced it on 2026-12-13.
//     There is no 6.2 terra or luna tier, so `terra` and `luna` stay put.
//   - `gpt-6.3-astra` (added 2026-12-13; OpenAI release 2026-12-11,
//     openai/codex models.json 219674a — the new bundled Codex default) is
//     generation 6.3's only tier and rides the same llmux codex passthrough
//     (llmux moved its own `astra` alias to gpt-6.3-astra[1m] and added the
//     generation alias `gpt-6.3` on 2026-12-13). Its openai/codex catalog
//     context_window is 272,000 — the same as gpt-6.2-astra — so it is a
//     declared row in metrics/model-profile.ts with the same numbers (249k
//     blocking limit, 240k auto-compact). The `[1m]` opt-in variant ships
//     alongside under the shared GPT `[1m]` policy. The `astra` /
//     `astra[1m]` / `gpt-6.3` shorthands point at `gpt-6.3-astra[1m]`. There
//     is no 6.3 sol, terra or luna tier, so `sol`, `terra`, `luna` and the
//     pinned `gpt-6.2` stay put.
//   - `claude-opus-5-6` and `claude-sonnet-5-6` (added 2026-12-22; Anthropic
//     release 2026-12-21, same prices as the 5.5 pair, 1M context, 128k
//     output; Claude Code >= 2.1.354) are the newest opus and sonnet. The
//     `opus` / `sonnet` shorthands select their `[1m]` spellings (llmux moved
//     its own `opus` / `sonnet` aliases to the same ids). The 5.5 ids stay
//     selectable and pinned (`opus-5-5*`, `sonnet-5-5*`). Neither 5.6 model can
//     turn thinking off (metrics/model-profile.ts `canDisableThinking`).
//   - `claude-fable-5-2` (added 2026-11-10; Anthropic release 2026-11-09) is
//     the newest fable and leads both claude blocks. Native 1M like 5.1 (no
//     200K mode); the `[1m]` spelling carries the declared 750k policy row and
//     is what the `fable` shorthands select (llmux moved its `fable` alias to
//     the same id). The 5.1 and 5 ids stay selectable and pinned.
//   - `grok-4.7` (added 2026-11-10; xAI release 2026-09-21, the llmux grok pin
//     since 2026-09-23) is the representative grok: the dashboard `grok[1m]`
//     nickname and the featured model-card button select it. Same 500k
//     window / 450k auto-compact declared row as 4.6. `grok-4.6` stays
//     selectable by its literal id.
//   - `grok-4.6` (added 2026-08-26) is DECLARED here rather than left to the
//     llmux catalog overlay: a cold start with no catalog snapshot must still
//     be able to select the model whose 450k auto-compact default is declared
//     policy in metrics/model-profile.ts.
//   - The `[1m]` entries are additive and share one convention: the Claude
//     Agent SDK (≥ 0.2.111) detects the suffix, strips it before the API call,
//     and injects the `context-1m-2025-08-07` beta header; llmux does the
//     equivalent for the codex `gpt-5.6-sol[1m]` id.
//
//     2026-08-26 — `claude-fable-5[1m]` joined them, reversing the earlier
//     "fable is native-1M so it must never carry the suffix" rule. Two facts
//     drove the reversal, and neither is "the bare id is small": the harness
//     does give bare fable a 1M window and a 977k blocking limit (native-1M
//     branch in metrics/model-profile.ts).
//       1. Profile identity. The declared 750k auto-compact default is a row
//          in POLICY_PROFILES keyed on the exact id `claude-fable-5[1m]`. The
//          bare id takes the derived native-1M branch, which carries NO
//          `autoCompactTokens` — so the requested threshold is unreachable on
//          that spelling.
//       2. Client accounting. The live llmux probe returned client
//          contextWindow 1,000,000 for the literal id and 200,000 for bare
//          `fable`, and confirmed the suffixed id is accepted upstream.
//     Both spellings stay selectable; the `fable` aliases point at the
//     suffixed one.
//
// Issue #656 regression guard: any shrinking of this list (as attempted in
// abandoned PR #652) silently deletes user-selectable models. Tests assert
// exact array equality — NOT just length — to catch that class of mistake.
// The only sanctioned removal is an owner-ordered retirement, recorded by id
// and date in that test (`gpt-5.5`, 2026-11-19).
export const AVAILABLE_MODELS = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-sonnet-4-6',
  'claude-sonnet-4-5-20250929',
  'claude-opus-4-5-20251101',
  'claude-haiku-4-5-20251001',
  'claude-fable-5-2[1m]',
  'claude-fable-5-1[1m]',
  'claude-fable-5[1m]',
  'claude-opus-5-6[1m]',
  'claude-opus-5-5[1m]',
  'claude-opus-5[1m]',
  'claude-opus-4-8[1m]',
  'claude-opus-4-7[1m]',
  'claude-opus-4-6[1m]',
  // Sonnet's 1M opt-in — one of the dashboard's representative models
  // (SSOT 2026-10-22 T4: opus / fable / sonnet / sol / astra [1m] + grok).
  'claude-sonnet-4-6[1m]',
  // Sonnet 5.5 / Haiku 5.5 `[1m]` rows (added 2026-11-10): the targets of the
  // `sonnet` / `haiku` shorthands, the same owners as the llmux catalog.
  'claude-sonnet-5-5[1m]',
  'claude-haiku-5-5[1m]',
  // Sonnet 5.6 `[1m]` (added 2026-12-22): the `sonnet` shorthand target, the
  // same owner as the llmux catalog.
  'claude-sonnet-5-6[1m]',
  'gpt-5.6-sol',
  'gpt-5.6-sol[1m]',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-6-astra',
  'gpt-6-astra[1m]',
  'gpt-6-luna',
  'gpt-6-luna[1m]',
  'gpt-6.1-sol',
  'gpt-6.1-sol[1m]',
  'gpt-6.1-terra',
  'gpt-6.1-terra[1m]',
  'gpt-6.2-sol',
  'gpt-6.2-sol[1m]',
  'gpt-6.2-astra',
  'gpt-6.2-astra[1m]',
  'gpt-6.3-astra',
  'gpt-6.3-astra[1m]',
  'grok-4.7',
  'grok-4.6',
] as const;

export type ModelId = (typeof AVAILABLE_MODELS)[number];

/**
 * Outcome of resolving raw model input on a user-facing model-set surface.
 *
 * Three cases, because two of them are failures that must be RENDERED
 * differently — see {@link UserSettingsStore.resolveModelInputDetailed}.
 */
export type ModelInputResolution =
  | { status: 'accepted'; modelId: string }
  | { status: 'rejected'; rejectedReason: string; suggestedModel: string }
  | { status: 'unknown' };

// Model aliases for user-friendly input.
//
// "Latest opus" contract:
//   - The bare `opus` and `opus[1m]` aliases follow the current latest opus
//     and are the single update point when a new opus release ships. To roll
//     forward, only these two rows + AVAILABLE_MODELS need to change —
//     DEFAULT_MODEL follows `opus` (since 2026-11-19), so it inherits the new
//     pointer (see below).
//   - Version-pinned aliases (`opus-4.8`, `opus-4.7`, ...) remain stable so
//     users who explicitly chose a generation don't get silently upgraded.
export const MODEL_ALIASES: Record<string, ModelId> = {
  // Unversioned Fable aliases follow the NEWEST fable (5.2 since 2026-11-10,
  // matching llmux's own `fable` alias) and land on its literal `[1m]` id —
  // the spelling that carries the declared 1M / 750k profile. Bump these rows
  // (plus AVAILABLE_MODELS) when a newer fable lands. Version-pinned aliases
  // (`fable-5-1*`, `fable-5*`) remain stable so a user who chose a generation
  // is not silently upgraded; bare full ids stay selectable.
  fable: 'claude-fable-5-2[1m]',
  'fable[1m]': 'claude-fable-5-2[1m]',
  'fable-5-2': 'claude-fable-5-2[1m]',
  'fable-5-2[1m]': 'claude-fable-5-2[1m]',
  'fable-5-1': 'claude-fable-5-1[1m]',
  'fable-5-1[1m]': 'claude-fable-5-1[1m]',
  'fable-5': 'claude-fable-5[1m]',
  'fable-5[1m]': 'claude-fable-5[1m]',
  // `sonnet` / `sonnet[1m]` follow the NEWEST sonnet (5.6 since 2026-12-22,
  // the llmux `sonnet` owner from the same sweep; 5.5 from 2026-11-10) and
  // land on its `[1m]` id — the same newest-[1m] rule as opus / fable.
  // `sonnet-5-6*` names 5.6; `sonnet-5-5*`, `sonnet-4.6*` and `sonnet-4.5`
  // stay pinned for users who chose that generation.
  sonnet: 'claude-sonnet-5-6[1m]',
  'sonnet[1m]': 'claude-sonnet-5-6[1m]',
  'sonnet-5-6': 'claude-sonnet-5-6[1m]',
  'sonnet-5-6[1m]': 'claude-sonnet-5-6[1m]',
  'sonnet-5-5': 'claude-sonnet-5-5[1m]',
  'sonnet-5-5[1m]': 'claude-sonnet-5-5[1m]',
  'sonnet-4.6': 'claude-sonnet-4-6',
  'sonnet-4.6[1m]': 'claude-sonnet-4-6[1m]',
  'sonnet-4.5': 'claude-sonnet-4-5-20250929',
  // `opus` / `opus[1m]` follow the current latest opus (5.6 since 2026-12-22;
  // 5.5 from 2026-09-28) — bump these two rows (plus AVAILABLE_MODELS) when a
  // new generation lands. Both point at the `[1m]` variant: bare Opus 5.6 is
  // a 200k profile, so the shorthand would otherwise silently hand the user a
  // fifth of the window they asked for. The llmux catalog maps its `opus`
  // alias to the same `claude-opus-5-6[1m]`. `opus-5-6` names 5.6 (1M);
  // `opus-5-5` pins 5.5 (1M); `opus-5` stays on the bare 200k Opus 5 id.
  opus: 'claude-opus-5-6[1m]',
  'opus-5-6': 'claude-opus-5-6[1m]',
  'opus-5-5': 'claude-opus-5-5[1m]',
  'opus-5': 'claude-opus-5',
  'opus-4.8': 'claude-opus-4-8',
  'opus-4.7': 'claude-opus-4-7',
  'opus-4.6': 'claude-opus-4-6',
  'opus-4.5': 'claude-opus-4-5-20251101',
  // `haiku` follows the newest haiku (5.5, released 2026-10-07; the llmux
  // `haiku` owner since 2026-10-08) on its `[1m]` id. `haiku-4.5` stays pinned.
  haiku: 'claude-haiku-5-5[1m]',
  'haiku[1m]': 'claude-haiku-5-5[1m]',
  'haiku-5-5': 'claude-haiku-5-5[1m]',
  'haiku-5-5[1m]': 'claude-haiku-5-5[1m]',
  'haiku-4.5': 'claude-haiku-4-5-20251001',
  // `gpt` points at gpt-5.6-sol (llmux codex backend). It is NOT the default
  // pointer any more — DEFAULT_MODEL follows `opus` since 2026-11-19 (it
  // followed this row from 2026-07-10). Version-pinned `gpt5.6` stays stable
  // so users who explicitly chose a generation don't get silently upgraded.
  // The `gpt5.5` alias was removed with the gpt-5.5 retirement (2026-11-19);
  // typing it is refused with a suggestion (model-profile.ts
  // RETIRED_MODEL_INPUTS). The canonical ids are already in AVAILABLE_MODELS,
  // so resolveModelInput accepts them directly — these aliases only cover the
  // shorthand spellings. Codex retires gpt-5.6-sol on 2026-12-23; moving
  // `gpt` / `gpt-5.6` off it is tracked in #1653.
  gpt: 'gpt-5.6-sol',
  // There is no bare `gpt-5.6` model — the spelling is kept as an alias to
  // the sol flagship so legacy persisted settings and muscle-memory input
  // keep resolving (llmux also maps the bare id to sol on the wire).
  'gpt-5.6': 'gpt-5.6-sol',
  'gpt5.6': 'gpt-5.6-sol',
  // Tier shorthands. `sol` / `sol[1m]` follow the NEWEST sol generation
  // (gpt-6.2-sol since 2026-11-18, matching llmux's own `sol` alias; it was
  // gpt-6.1-sol from 2026-10-14) and land on its `[1m]` row — same rule as
  // `astra` / `fable` / `opus`: a family shorthand selects the spelling whose
  // SDK-side window is actually 1M (1M window / 977k blocking limit / 600k
  // trigger). `gpt-6.2` and `gpt-6.1` are the generation spellings, each on
  // its own generation's flagship (sol); a generation alias is pinned, so
  // `gpt-6.1` does not move. gpt-6.1-sol and gpt-5.6-sol stay reachable by
  // their literal ids (and gpt-5.6-sol by the pinned `gpt-5.6` / `gpt5.6`
  // aliases above); bump `sol` / `sol[1m]` (plus AVAILABLE_MODELS) when a
  // newer sol generation lands. Generation 6.3 has no sol tier, so `sol`
  // stays on 6.2.
  sol: 'gpt-6.2-sol[1m]',
  'sol[1m]': 'gpt-6.2-sol[1m]',
  'gpt-6.2': 'gpt-6.2-sol[1m]',
  'gpt-6.1': 'gpt-6.1-sol[1m]',
  // `terra` / `terra[1m]` follow the NEWEST terra generation (gpt-6.1-terra
  // since 2026-11-10, matching llmux's own `terra` alias) and land on its
  // `[1m]` row — the same newest-[1m] family-shorthand rule as `sol`. The
  // bare gpt-6.1-terra (500k) and gpt-5.6-terra stay reachable by their
  // literal ids. `gpt-6.1` stays on sol, generation 6.1's flagship.
  // Generations 6.2 and 6.3 have no terra tier, so `terra` stays on 6.1.
  terra: 'gpt-6.1-terra[1m]',
  'terra[1m]': 'gpt-6.1-terra[1m]',
  // `luna` / `luna[1m]` follow the newest luna (gpt-6-luna, released
  // 2026-09-22; the llmux `luna` owner since 2026-10-06) on its `[1m]` row —
  // the same newest-[1m] rule as sol / terra / astra. gpt-5.6-luna stays
  // selectable by its literal id.
  luna: 'gpt-6-luna[1m]',
  'luna[1m]': 'gpt-6-luna[1m]',
  // `astra` / `astra[1m]` follow the NEWEST astra generation (gpt-6.3-astra
  // since 2026-12-13, matching llmux's own `astra` alias; it was
  // gpt-6.2-astra from 2026-11-18 and gpt-6-astra from 2026-09-07) and land
  // on its `[1m]` opt-in id — the shorthand a user types must land on the
  // spelling whose SDK-side window is actually 1M (same rule as `sol` /
  // `opus` / `fable`). `astra[1m]` is included for the
  // same reason `sol[1m]` is: the tier-shorthand + explicit `[1m]` spelling
  // is real muscle-memory input and the llmux catalog only advertises the
  // bare `astra` alias, so without this row `astra[1m]` would resolve to
  // `null` at the store even though its resolved id is a valid allow-list
  // member. The bare gpt-6.3-astra (272k) and both gpt-6.2-astra ids stay
  // selectable by their literal spellings; bump these rows (plus
  // AVAILABLE_MODELS) when a newer astra lands. `gpt-6.3` is generation
  // 6.3's spelling: 6.3 ships only astra, so it lands on the same `[1m]` id
  // (llmux maps its own `gpt-6.3` to the bare gpt-6.3-astra). Like
  // `gpt-6.2` / `gpt-6.1`, it is pinned to its generation and does not move.
  astra: 'gpt-6.3-astra[1m]',
  'astra[1m]': 'gpt-6.3-astra[1m]',
  'gpt-6.3': 'gpt-6.3-astra[1m]',
  // gpt-6 (2026-09-03 release, wired 2026-09-07). Selectable, NOT the
  // default, and `gpt` above still points at gpt-5.6-sol. `gpt-6` / `gpt6` are
  // the pinned generation spellings and stay on generation 6's astra `[1m]`
  // id; the bare `gpt-6-astra` (272k) stays selectable by its literal
  // spelling.
  'gpt-6': 'gpt-6-astra[1m]',
  gpt6: 'gpt-6-astra[1m]',
  // 1M-context opt-in variants.
  'opus[1m]': 'claude-opus-5-6[1m]',
  'opus-5-6[1m]': 'claude-opus-5-6[1m]',
  'opus-5-5[1m]': 'claude-opus-5-5[1m]',
  'opus-5[1m]': 'claude-opus-5[1m]',
  'opus-4.8[1m]': 'claude-opus-4-8[1m]',
  'opus-4.7[1m]': 'claude-opus-4-7[1m]',
  'opus-4.6[1m]': 'claude-opus-4-6[1m]',
};

/**
 * The one id every opus-family USER DEFAULT converges on.
 *
 * Exported so the startup one-shot in `deploy/force-migrate-opus-1m.ts`
 * imports the same literal. That eager import constructs the settings singleton
 * before `main()`, so `src/index.ts` reloads it after an applied migration.
 *
 * Deliberately NOT moved with `opus` on 2026-12-22 (Opus 5.6): the migration's
 * marker is target-aware, so a new value here re-runs it at the next boot and
 * rewrites every stored opus-family default — a user-data migration, which is
 * the owner's decision, not part of a model sweep.
 */
export const OPUS_DEFAULT_MIGRATION_TARGET: ModelId = 'claude-opus-5-5[1m]';

/** Every claude opus generation, bare or `[1m]`, dated or not. */
const OPUS_FAMILY_RE = /^claude-opus-/i;

/**
 * `[major, minor]` of a claude opus id — `claude-opus-5` (5.0), `claude-opus-5-6` (5.6), with `[1m]` and / or a
 * `-YYYYMMDD` date — case- and whitespace-insensitive; undefined for anything else.
 */
function opusGenerationOf(model: string): readonly [number, number] | undefined {
  const m = /^claude-opus-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/.exec(model.trim().toLowerCase());
  return m ? [Number(m[1]), m[2] === undefined ? 0 : Number(m[2])] : undefined;
}

/**
 * True when `model` is a claude opus id of a NEWER generation than the opus id `than`. The stored-default one-shots
 * (`deploy/force-migrate-opus-1m.ts`, `deploy/migrate-all-users-opus-once.ts`) leave such a default alone: none of
 * them may move a user back to an older opus, even where its marker is missing (#1689 review round 4).
 */
export function isNewerOpusGeneration(model: unknown, than: string): boolean {
  if (typeof model !== 'string') return false;
  const stored = opusGenerationOf(model);
  const target = opusGenerationOf(than);
  if (!stored || !target) return false;
  return stored[0] > target[0] || (stored[0] === target[0] && stored[1] > target[1]);
}

/**
 * Migrate ONE persisted user-default model id to the current opus target.
 *
 * Scope is deliberately narrow — user DEFAULTS only, opus family only:
 *   - `claude-opus-*` (4.5 … 5.5, bare or `[1m]`) → `claude-opus-5-5[1m]`;
 *   - an opus default of a NEWER generation than the target (Opus 5.6, bare,
 *     `[1m]` or dated) is returned BYTE-identical: a migration never moves a
 *     stored default back to an older opus (#1689 review round 4) — it can
 *     still run on a data dir whose marker is missing;
 *   - anything else is returned BYTE-identical, including whitespace/case
 *     oddities (normalisation is `coerceToAvailableModel`'s job, and a
 *     migration that "tidied" a non-opus value would be indistinguishable
 *     from the all-user rewrite this replaced).
 *
 * Total and idempotent: the target is itself opus-family, so re-applying is a
 * fixpoint, and a non-string input passes straight through.
 */
export function migrateOpusDefaultModel(model: string): string {
  if (typeof model !== 'string') return model;
  if (!OPUS_FAMILY_RE.test(model.trim().toLowerCase())) return model;
  if (isNewerOpusGeneration(model, OPUS_DEFAULT_MIGRATION_TARGET)) return model;
  return OPUS_DEFAULT_MIGRATION_TARGET;
}

// DEFAULT_MODEL is a logical pointer to the current latest opus — the `opus`
// alias, `claude-opus-5-6[1m]` today — since 2026-11-19 (owner instruction;
// it followed the `gpt` alias, gpt-5.6-sol, from 2026-07-10, and was
// opus[1m] before that). Bumping MODEL_ALIASES.opus propagates here
// automatically. It reaches brand-new users, users with no stored default, and
// stored or session values that no longer resolve (coerceToAvailableModel).
// Users whose SAVED default was the old one (gpt-5.6-sol — the store writes
// DEFAULT_MODEL into every record it creates) or the retired gpt-5.5 were
// moved to opus once on 2026-11-19 (deploy/migrate-default-gpt-to-opus-once.ts);
// every other saved choice is kept, and a user may switch back.
// The `??` literal is a defence-in-depth fallback for the (test-asserted)
// case where the alias is ever dropped; the Issue #656 exact-set test fails
// loud at CI time before that branch matters. deploy/main-env-bootstrap.ts
// mirrors the literal (parity-tested).
export const DEFAULT_MODEL: ModelId = MODEL_ALIASES.opus ?? 'claude-opus-5-6[1m]';

/**
 * Coerce arbitrary stored input to a known ModelId, falling back to DEFAULT_MODEL.
 *
 * - Accepts null/undefined/non-string → DEFAULT_MODEL.
 * - Trims + lowercases (handles hand-edited JSON with whitespace or uppercase
 *   `[1M]` typos).
 * - Known entries pass through unchanged (including legacy but-still-valid
 *   `claude-sonnet-4-6`, `claude-opus-4-5-20251101`, etc.).
 * - Unknown entries fall back to DEFAULT_MODEL.
 *
 * Used by: loadSettings, session-registry deserialize path, and
 * deploy/main-env-bootstrap normalization.
 */
export function coerceToAvailableModel(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return DEFAULT_MODEL;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return DEFAULT_MODEL;
  // Refused spellings never survive a round-trip, no matter where they came
  // from. `grok-4.6[1m]` is the live case: llmux forwards grok ids verbatim
  // upstream, so persisting it would send xAI a model name that does not
  // exist — and rewriting it to `grok-4.6` would silently serve a different
  // model. Checked BEFORE the allow-list/catalog so a catalog that advertises
  // the fake id cannot launder it into persisted state.
  const compatibility = resolveModelInputCompatibility(normalized);
  if (compatibility && isRejectedModelInput(compatibility)) return DEFAULT_MODEL;
  if ((AVAILABLE_MODELS as readonly string[]).includes(normalized)) {
    return normalized;
  }
  // llmux model-catalog overlay: ids llmux advertises (e.g. `grok-4.5`) are
  // valid even though they are not in the static allow-list. Matching is
  // case-insensitive; the CANONICAL catalog id is returned.
  const catalogEntry = modelCatalog.getById(normalized);
  if (catalogEntry) return catalogEntry.id;
  return DEFAULT_MODEL;
}

export type { EffortLevel } from 'soma-lib';
// Effort levels — everything llmux publishes per model (soma-lib
// `EFFORT_LEVELS`): the SDK's five plus `ultra`, which only the codex tiers
// whose catalog menu lists it run (sol / terra / astra). The runtime clamps a
// level to the model's menu and runs `ultra` as `max` — no backend takes
// `ultra` on the wire (build-stream-options).
export { EFFORT_LEVELS } from 'soma-lib';
export const DEFAULT_EFFORT: EffortLevel = 'xhigh';

/** Coerce arbitrary stored input to a known EffortLevel, falling back to DEFAULT_EFFORT. */
export function coerceEffort(value: unknown): EffortLevel {
  return (EFFORT_LEVELS as readonly unknown[]).includes(value) ? (value as EffortLevel) : DEFAULT_EFFORT;
}

// Thinking (adaptive reasoning) toggle
export const DEFAULT_THINKING_ENABLED = true;

// Thinking summary (show thinking output in Slack) toggle
export const DEFAULT_SHOW_THINKING = true;

// UI display themes — 3-tier system (shared across Session List, Thread Header, Turn End, AskUser)
const SESSION_THEMES = ['default', 'compact', 'minimal'] as const;
export type SessionTheme = (typeof SESSION_THEMES)[number];
const DEFAULT_THEME: SessionTheme = 'default';

/**
 * The web dashboard's view (SSOT 2026-11-01): `minimal` — the board and, in a
 * detail card, the task list and the chat — or `advanced`, everything. The
 * dashboard's own; it feeds no prompt.
 */
export const DASHBOARD_MODES = ['minimal', 'advanced'] as const;
export type DashboardMode = (typeof DASHBOARD_MODES)[number];
/**
 * Which of the dashboard's three layouts (.prd/20 §5) each mode draws — 1안 by
 * default. The dashboard's own, like the mode; it feeds no prompt.
 */
export const DASHBOARD_PLANS = ['1', '2', '3'] as const;
export type DashboardPlan = (typeof DASHBOARD_PLANS)[number];
export const THEME_NAMES: Record<SessionTheme, string> = {
  default: 'Default (Rich Card)',
  compact: 'Compact',
  minimal: 'Minimal',
};

// Legacy theme migration map (12-letter system → 3-tier)
type LegacyTheme = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L';
const LEGACY_THEME_MAP: Record<LegacyTheme, SessionTheme> = {
  A: 'minimal',
  B: 'minimal',
  C: 'compact',
  D: 'compact',
  E: 'default',
  F: 'compact',
  G: 'default',
  H: 'default',
  I: 'default',
  J: 'default',
  K: 'default',
  L: 'default',
};

/** Migrate legacy A-L theme to 3-tier. Returns as-is if already 3-tier. */
export function migrateLegacyTheme(theme: string): SessionTheme {
  if (SESSION_THEMES.includes(theme as SessionTheme)) return theme as SessionTheme;
  const legacy = LEGACY_THEME_MAP[theme.toUpperCase() as LegacyTheme];
  return legacy ?? DEFAULT_THEME;
}

export interface UserSettings {
  userId: string;
  defaultDirectory: string;
  /**
   * Legacy boolean permission flag. Superseded by `permissionMode` but kept for
   * backward-compatible migration (`true` → `bypass`). New writes go through
   * `setUserPermissionMode`, which keeps this field in sync.
   */
  bypassPermission: boolean;
  /**
   * Tri-state permission mode: `auto` (default) | `bypass` (unsafe) | `legacy`.
   * Undefined → resolved via `resolvePermissionMode` (default `auto`).
   */
  permissionMode?: PermissionMode;
  persona: string; // persona file name (without .md extension)
  /**
   * Default model for new sessions. Usually a static `ModelId`, but may be a
   * llmux model-catalog id (e.g. `grok-4.5`) — the catalog overlay extends
   * the static allow-list without shrinking it (#656).
   */
  defaultModel: string;
  defaultLogVerbosity?: LogVerbosity; // default log verbosity for new sessions
  sessionTheme?: SessionTheme; // UI display theme. undefined = default ('default' Rich Card)
  defaultEffort?: EffortLevel; // default effort level for new sessions
  /** Whether extended thinking (adaptive reasoning) is enabled for new sessions. Default: true */
  thinkingEnabled?: boolean;
  /** Whether thinking output is shown in Slack. Default: true */
  showThinking?: boolean;
  /** Whether sandbox is disabled for this user. Default: false (sandbox ON). Admin-only toggle. */
  sandboxDisabled?: boolean;
  /**
   * Whether `key` / `key rotate` may hand this user their llmux client key — the one their soma-work work is metered
   * by — for Claude Code / Codex on their own machine. Default: false (off, admins included). Admin-only toggle: the
   * dashboard settings "Claude Code 키" tab. Their soma-work work keeps its per-user key either way.
   */
  llmuxKeyAccess?: boolean;
  /**
   * An admin turned this user's key access off but the key they may have taken could not be rotated yet (llmux
   * refused or was unreachable). Shown on the Claude Code 키 tab with a retry; cleared once the key is rotated.
   */
  llmuxKeyRevokePending?: boolean;
  /**
   * Whether sandbox network access is disabled for this user. Default: false
   * (network ON — preset dev-domain allowlist applied). Any user may toggle.
   * No effect while `sandboxDisabled` is true.
   */
  networkDisabled?: boolean;
  /**
   * #1535 (RN-3) — the default run location of the person's new cards: one of their own nodes (its id), or absent (the
   * main host). `node default`, the settings page 노드 tab.
   */
  defaultRunNode?: string;
  lastUpdated: string;
  // Jira integration
  jiraAccountId?: string;
  jiraName?: string;
  /** Slack `real_name` (from `users.info`). Used as a display label. */
  slackName?: string;
  /**
   * Slack profile `display_name` — the short handle shown in chat, which users
   * type to reference each other (e.g. "Z"). Often differs from `slackName`
   * (`real_name`, e.g. "Zhuge"). Captured so cross-user skill invocation
   * (`$Z:skill`) resolves the display name, not just the real_name.
   */
  slackDisplayName?: string;
  /** Epoch ms of the last Slack identity (display_name) sync — drives TTL refresh. */
  slackIdentitySyncedAt?: number;
  /**
   * Commit identity (Co-Authored-By) and the dashboard login fallback: copied
   * from the Slack profile on the user's first turn, or self-set (`set email`).
   */
  email?: string;
  /** The Slack account email last seen (`users.info`) — see {@link UserSettingsStore.syncSlackAccountEmail}. */
  slackEmail?: string;
  /**
   * Whether `email` follows a Slack email change. `true`: `email` is the Slack
   * copy (the first-turn copy, or a record from before tracking whose `email`
   * equalled the Slack address when first seen). `false`: the user chose it
   * (`set email`, the dashboard) — never overwritten. Absent: not decided yet.
   */
  emailFollowsSlack?: boolean;
  /** Model rating (0-10, default 5). Used for <your_rating> context tag. */
  rating?: number;
  /** Pending rating change notification (consumed once after user changes rating). */
  pendingRatingChange?: { from: number; to: number };
  // User acceptance (admin approval)
  accepted: boolean;
  acceptedBy?: string;
  acceptedAt?: string;
  // Notification preferences
  notification?: NotificationSettings;
  /**
   * Compaction threshold (percent). Integer 50–95. When the current turn's
   * context-usage% reaches this value, the next user turn is auto-compacted.
   * Undefined = use `DEFAULT_COMPACT_THRESHOLD` (no migration needed).
   * See #617.
   */
  compactThreshold?: number;
  /**
   * Autogoal mode. When `true`, the first user instruction in a session that
   * has no active/queued goal is automatically promoted to the session goal.
   * Toggled via `goal auto` / `set goal auto`. Undefined ⇒ default `false`.
   */
  autoGoalEnabled?: boolean;
  /** The web dashboard's view (SSOT 2026-11-01). Undefined (or unknown) ⇒ `minimal`. */
  dashboardMode?: DashboardMode;
  /**
   * #771 — the language the dashboard, the Slack thread's bot text and the
   * model's answers use. Undefined (or unknown) ⇒ `ko`. Set by `lang ko|en`,
   * the dashboard's top-right toggle and the settings page.
   */
  displayLanguage?: DisplayLang;
  /** The dashboard's layout plan (.prd/20). Undefined (or unknown) ⇒ `'1'`. */
  dashboardPlan?: DashboardPlan;
  /** The user's surface layouts (.prd/21): edited presets, defaults per surface, the thread card. */
  dashboardLayout?: DashboardLayoutDoc;
  /**
   * E4 ③ (.prd/19 D9 e) — the most one epic tree may spend (USD) before the
   * host stops starting its children and waking it; the owner's own
   * instructions still run. Undefined ⇒ {@link DEFAULT_EPIC_COST_LIMIT_USD}.
   */
  epicCostLimitUsd?: number;
  /**
   * E4 ④a-2 (.prd/19 D12) — this user may make epic tasks (`kind: 'epic'` on
   * the new-task API). Set via `/z epictasks on|off`. Undefined ⇒ `false`.
   */
  epicTasks?: boolean;
  /** This user has projects on the dashboard (experimental). Set via `/z projects on|off`. Undefined ⇒ `false`. */
  projects?: boolean;
  /**
   * Per-user default for a new goal's auto-continuation cap
   * (`SessionGoal.maxContinuations`). Set via `goal max <N>` / `set goal <N>`.
   * Undefined ⇒ `DEFAULT_GOAL_MAX_CONTINUATIONS` (10). Bounded
   * {@link GOAL_MAX_CONTINUATIONS_MIN}..{@link GOAL_MAX_CONTINUATIONS_MAX}.
   */
  goalMaxContinuations?: number;
  /**
   * Per-user autoskills. Each entry is a skill NAME (kebab-case, resolved via
   * the same user→local→plugin fallback chain as `$skill`). When non-empty,
   * the FIRST turn of every new session visibly force-fires these skills —
   * exactly like the user had typed `$using-ssot $using-zwriting` (RPG banner +
   * `<invoked_skills>` block injected into that turn's prompt), AFTER the
   * Autogoal step. Not a silent system-prompt embed. Managed via the
   * `autoskill` command + card. Undefined ⇒ none.
   */
  autoskills?: string[];
  /**
   * #767 — people whose instructions in this user's work threads run without
   * asking ("해당 사람의 지시 항상 승인"). Added from an instruction approval
   * request; listed and removed on the dashboard settings page. Undefined ⇒ none.
   */
  trustedInstructors?: TrustedInstructor[];
}

/** #767 — one person on a user's always-approve list. */
export interface TrustedInstructor {
  userId: string;
  /** Their display name when they were added (the list shows it). */
  name?: string;
  addedAt: number;
}

/** Max number of auto-injected skills a user may register. */
export const MAX_AUTOSKILLS = 20;

/** #767 — max number of people on a user's always-approve list. */
export const MAX_TRUSTED_INSTRUCTORS = 50;

// Goal auto-continuation cap bounds (S4). The default lives in
// `src/types.ts` (`DEFAULT_GOAL_MAX_CONTINUATIONS`) which the package tree
// cannot import; this store only validates/clamps the user-supplied override.
export const GOAL_MAX_CONTINUATIONS_MIN = 1;
export const GOAL_MAX_CONTINUATIONS_MAX = 1000;

/**
 * Clamp/validate a user-supplied goal max-continuations value. Throws a
 * user-facing `Error` (surfaced verbatim to Slack) on a non-integer; clamps
 * an out-of-range integer into the valid band.
 */
export function validateGoalMaxContinuations(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('goal max must be an integer');
  }
  return Math.min(GOAL_MAX_CONTINUATIONS_MAX, Math.max(GOAL_MAX_CONTINUATIONS_MIN, value));
}

// E4 ③ (.prd/19 D9 e): one epic tree's cost limit, USD.
export const DEFAULT_EPIC_COST_LIMIT_USD = 50;
export const EPIC_COST_LIMIT_MAX_USD = 10_000;

/** Validate an epic cost limit: a positive finite number of dollars, at most the max. Throws a user-facing `Error`. */
export function validateEpicCostLimitUsd(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('epic cost limit must be a positive number of dollars');
  }
  return Math.min(EPIC_COST_LIMIT_MAX_USD, value);
}

// Compaction Tracking (#617): threshold bounds + default.
export const DEFAULT_COMPACT_THRESHOLD = 80;
export const COMPACT_THRESHOLD_MIN = 50;
export const COMPACT_THRESHOLD_MAX = 95;

/**
 * Validate a compactThreshold value. Throws a user-facing `Error` on failure.
 * Error messages are surfaced verbatim to Slack via the command handler.
 */
export function validateCompactThreshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('compactThreshold must be an integer');
  }
  if (value < COMPACT_THRESHOLD_MIN || value > COMPACT_THRESHOLD_MAX) {
    throw new Error(`compactThreshold must be in [${COMPACT_THRESHOLD_MIN}, ${COMPACT_THRESHOLD_MAX}]`);
  }
  return value;
}

export interface NotificationSettings {
  slackDm?: boolean;
  webhookUrl?: string;
  telegramChatId?: string;
  categories?: {
    userAskQuestion?: boolean;
    workflowComplete?: boolean;
    exception?: boolean;
  };
}

interface SlackJiraMapping {
  [slackId: string]: {
    jiraAccountId: string;
    name: string;
    slackName?: string;
    jiraName?: string;
  };
}

interface SettingsData {
  [userId: string]: UserSettings;
}

/**
 * File-based store for user settings persistence
 * Stores user preferences like default working directory
 */
export class UserSettingsStore {
  private settingsFile: string;
  private mappingFile: string;
  private settings: SettingsData = {};
  private slackJiraMapping: SlackJiraMapping = {};

  constructor(dataDir?: string) {
    // Use data directory or default to project root
    const dir = dataDir || ENV_DATA_DIR;

    // Ensure data directory exists
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      logger.info('Created data directory', { dir });
    }

    this.settingsFile = path.join(dir, 'user-settings.json');
    this.mappingFile = path.join(dir, 'slack_jira_mapping.json');
    this.loadSettings();
    this.loadSlackJiraMapping();
  }

  /**
   * Load settings from file
   */
  private loadSettings(): void {
    try {
      if (fs.existsSync(this.settingsFile)) {
        const data = fs.readFileSync(this.settingsFile, 'utf8');
        this.settings = JSON.parse(data);
        let didUpdate = false;
        for (const userSettings of Object.values(this.settings)) {
          // Coerce to the current allow-list. Known-legacy ids (e.g. sonnet-4-6,
          // opus-4-5-20251101) pass through; only unknown/missing values fall
          // back to DEFAULT_MODEL.
          const coerced = coerceToAvailableModel(userSettings.defaultModel);
          if (coerced !== userSettings.defaultModel) {
            userSettings.defaultModel = coerced;
            didUpdate = true;
          }
          // Migration: grandfathering — existing users without accepted field get accepted=true
          if ((userSettings as any).accepted === undefined) {
            userSettings.accepted = true;
            didUpdate = true;
          }
          // Coerce unknown defaultEffort values to DEFAULT_EFFORT
          if (userSettings.defaultEffort !== undefined) {
            const coerced = coerceEffort(userSettings.defaultEffort);
            if (coerced !== userSettings.defaultEffort) {
              userSettings.defaultEffort = coerced;
              didUpdate = true;
            }
          }
        }
        if (didUpdate) {
          this.saveSettings();
          logger.info('Updated user settings model defaults', {
            userCount: Object.keys(this.settings).length,
          });
        }
        logger.info('Loaded user settings', {
          userCount: Object.keys(this.settings).length,
        });
      } else {
        this.settings = {};
        logger.info('No existing settings file, starting fresh');
      }
    } catch (error) {
      logger.error('Failed to load user settings', error);
      this.settings = {};
    }
  }

  /**
   * Load Slack-Jira mapping from file
   */
  private loadSlackJiraMapping(): void {
    try {
      if (fs.existsSync(this.mappingFile)) {
        const data = fs.readFileSync(this.mappingFile, 'utf8');
        this.slackJiraMapping = JSON.parse(data);
        logger.info('Loaded Slack-Jira mapping', {
          mappingCount: Object.keys(this.slackJiraMapping).length,
        });
      } else {
        this.slackJiraMapping = {};
        logger.info('No Slack-Jira mapping file found');
      }
    } catch (error) {
      logger.error('Failed to load Slack-Jira mapping', error);
      this.slackJiraMapping = {};
    }
  }

  /**
   * Reload Slack-Jira mapping (for runtime updates)
   */
  reloadSlackJiraMapping(): void {
    this.loadSlackJiraMapping();
  }

  /**
   * Re-read `user-settings.json` from disk, replacing in-memory state.
   *
   * Exists for exactly one caller: the startup opus migration
   * (`deploy/force-migrate-opus-1m.ts`) rewrites the file from `main()`, but
   * `src/index.ts` statically imports this module, so the singleton has
   * ALREADY loaded by then. Without this seam the process that performed the
   * migration keeps serving pre-migration defaults from memory until the next
   * boot — disk and memory disagreeing inside one process.
   *
   * Read-only by construction: it reruns {@link loadSettings}, which writes
   * only when its own coercion pass changes something (nothing, right after a
   * migration to allow-list ids). It is NOT a second migration authority —
   * the rewrite decision stays entirely in the one-shot.
   */
  reloadSettings(): void {
    this.loadSettings();
  }

  /**
   * Save settings to file
   */
  private saveSettings(): void {
    try {
      // rules/config.md rule 3 — temp write + rename, previous generation kept
      // as `.bak`; the dashboard settings page writes here too (SSOT 2026-10-23 T2).
      atomicWriteJson(this.settingsFile, this.settings);
      logger.debug('Saved user settings to file');
    } catch (error) {
      logger.error('Failed to save user settings', error);
    }
  }

  /**
   * Update user's Jira info from Slack-Jira mapping
   * Called when a user sends a message to sync their Jira info
   */
  updateUserJiraInfo(userId: string, slackName?: string): boolean {
    const mapping = this.slackJiraMapping[userId];
    if (!mapping) {
      logger.debug('No Jira mapping found for user', { userId });
      return false;
    }

    const existing = this.settings[userId];
    const needsUpdate =
      !existing ||
      existing.jiraAccountId !== mapping.jiraAccountId ||
      existing.jiraName !== mapping.name ||
      (slackName && existing.slackName !== slackName);

    if (needsUpdate) {
      // Patch only the Jira-related fields so unrelated settings (e.g.
      // networkDisabled, sandboxDisabled, sessionTheme, notification, etc.)
      // are preserved. Previously this path overwrote the whole record and
      // silently reset any field not listed here.
      this.patchUserSettings(userId, {
        jiraAccountId: mapping.jiraAccountId,
        jiraName: mapping.name,
        slackName: slackName || mapping.slackName || existing?.slackName,
      });
      logger.info('Updated user Jira info', {
        userId,
        jiraAccountId: mapping.jiraAccountId,
        jiraName: mapping.name,
        slackName,
      });
      return true;
    }

    return false;
  }

  /**
   * Get user's Jira account ID
   */
  getUserJiraAccountId(userId: string): string | undefined {
    return this.settings[userId]?.jiraAccountId;
  }

  /**
   * Get user's Jira name
   */
  getUserJiraName(userId: string): string | undefined {
    return this.settings[userId]?.jiraName;
  }

  /**
   * Get user's email (auto-fetched from Slack profile)
   */
  getUserEmail(userId: string): string | undefined {
    return this.settings[userId]?.email;
  }

  /**
   * Set user's email. `source` says who picked it: `'user'` (`set email`, the
   * dashboard) is a choice and never follows Slack; `'slack'` is the first-turn
   * copy of the Slack profile email and follows later Slack changes.
   */
  setUserEmail(userId: string, email: string, source: 'user' | 'slack' = 'user'): void {
    const emailFollowsSlack = source === 'user' ? false : email ? true : undefined;
    this.patchUserSettings(userId, { email, emailFollowsSlack });
    logger.info('Set user email', { userId, email, source });
  }

  /**
   * Record the user's Slack account email and let `email` follow a change of
   * it. `email` follows each Slack change while `emailFollowsSlack` is true,
   * the first sync included (a copy saved without its sync still follows). A
   * record the store has not marked either way (one from before tracking) is
   * marked a Slack copy the first time the store sees its `email` equal to the
   * Slack address; one whose `email` differs is never overwritten on a guess.
   * A user's choice (`emailFollowsSlack: false`) always stays. No Slack email
   * (missing scope, failed fetch) and an unknown user change nothing.
   */
  syncSlackAccountEmail(userId: string, slackEmail: string | undefined): void {
    const next = slackEmail?.trim();
    const existing = this.settings[userId];
    if (!next || !existing) return;
    const seen = existing.slackEmail;
    if (seen?.toLowerCase() === next.toLowerCase()) return;
    const previous = existing.email;
    const same = previous?.toLowerCase() === next.toLowerCase();
    // Unmarked and seen for the first time: it is the Slack copy only if it equals the Slack address.
    const followsSlack = existing.emailFollowsSlack ?? (seen === undefined && same ? true : undefined);
    // A marked copy follows even on its first sync (the copy may have been saved without one).
    const follows = followsSlack === true && !same;
    this.patchUserSettings(userId, {
      slackEmail: next,
      ...(followsSlack === true ? { emailFollowsSlack: true } : {}),
      ...(follows ? { email: next } : {}),
    });
    if (follows) logger.info('User email followed the Slack account email', { userId, from: previous, to: next });
  }

  /**
   * Record the user's Slack `display_name` (the handle shown in chat) and stamp
   * the identity sync time. Drives cross-user skill invocation by display name
   * (`$Z:skill`). No-op when the value is unchanged so a stale-refresh that
   * finds the same name doesn't churn the system-prompt cache.
   */
  setUserSlackDisplayName(userId: string, displayName: string): void {
    const existing = this.settings[userId];
    if (existing?.slackDisplayName === displayName && existing.slackIdentitySyncedAt) {
      // Same name — just refresh the sync stamp without an invalidation.
      existing.slackIdentitySyncedAt = Date.now();
      this.saveSettings();
      return;
    }
    this.patchUserSettings(userId, { slackDisplayName: displayName, slackIdentitySyncedAt: Date.now() });
    logger.info('Set user Slack display name', { userId, displayName });
  }

  /**
   * Whether the user's Slack display_name should be (re-)fetched from Slack:
   * true when never synced, or synced longer than `ttlMs` ago. Periodic refresh
   * keeps the display name current when a user renames themselves in Slack.
   */
  shouldRefreshSlackIdentity(userId: string, ttlMs: number): boolean {
    const at = this.settings[userId]?.slackIdentitySyncedAt;
    if (typeof at !== 'number') return true;
    return Date.now() - at > ttlMs;
  }

  /**
   * Get user's model rating (0-10, default 5)
   */
  getUserRating(userId: string): number {
    const rating = this.settings[userId]?.rating;
    return typeof rating === 'number' ? Math.max(0, Math.min(10, rating)) : 5;
  }

  /**
   * Set user's model rating (clamped to 0-10)
   */
  setUserRating(userId: string, rating: number): void {
    const clamped = Math.max(0, Math.min(10, rating));
    this.patchUserSettings(userId, { rating: clamped } as Partial<UserSettings>);
    logger.info('Set user rating', { userId, rating: clamped });
  }

  /**
   * Change the rating the way `rate +/-` does — one path for Slack and the
   * dashboard (SSOT 2026-10-23 T2): clamp to 0–10, store, and record the
   * pending note the agent is told about, only when the value moved.
   */
  changeUserRating(userId: string, rating: number): { from: number; to: number } {
    const from = this.getUserRating(userId);
    const to = Math.max(0, Math.min(10, Math.round(rating)));
    if (to === from) return { from, to };
    this.setUserRating(userId, to);
    this.setPendingRatingChange(userId, { from, to });
    return { from, to };
  }

  /**
   * Set pending rating change notification (consumed once on next message)
   */
  setPendingRatingChange(userId: string, change: { from: number; to: number }): void {
    this.patchUserSettings(userId, { pendingRatingChange: change } as Partial<UserSettings>);
  }

  /**
   * Consume pending rating change (read and clear). Returns null if none pending.
   */
  consumePendingRatingChange(userId: string): { from: number; to: number } | null {
    const change = this.settings[userId]?.pendingRatingChange;
    if (!change) return null;
    this.patchUserSettings(userId, { pendingRatingChange: undefined } as Partial<UserSettings>);
    return change;
  }

  /**
   * Patch one or more fields on a user's settings record.
   * Creates a new record with defaults if the user does not yet exist.
   * Saves to disk after applying the patch.
   */
  private patchUserSettings(userId: string, patch: Partial<UserSettings>): void {
    if (this.settings[userId]) {
      Object.assign(this.settings[userId], patch, { lastUpdated: new Date().toISOString() });
    } else {
      this.settings[userId] = {
        userId,
        defaultDirectory: '',
        bypassPermission: false,
        persona: 'default',
        defaultModel: DEFAULT_MODEL,
        accepted: true,
        lastUpdated: new Date().toISOString(),
        ...patch,
      };
    }
    this.saveSettings();
    // Centralised invalidation — every settings mutation funnels through
    // here, so hooking the hot path once covers persona / model / verbosity
    // / effort / theme / bypass / network etc without call-site duplication.
    fireSettingsInvalidate(userId);
  }

  /**
   * Get user's bypass permission setting
   */
  getUserBypassPermission(userId: string): boolean {
    return this.settings[userId]?.bypassPermission ?? false;
  }

  /**
   * Resolve the user's effective permission mode (`auto` | `bypass` | `legacy`).
   * Defaults to `auto`; migrates a legacy `bypassPermission:true` to `bypass`.
   */
  getUserPermissionMode(userId: string): PermissionMode {
    return resolvePermissionMode(this.settings[userId]);
  }

  /**
   * Set the user's permission mode. Keeps the legacy `bypassPermission` boolean
   * in sync so any remaining boolean readers stay consistent.
   */
  setUserPermissionMode(userId: string, mode: PermissionMode): void {
    if (!isPermissionMode(mode)) {
      logger.warn('Ignoring invalid permission mode', { userId, mode });
      return;
    }
    this.patchUserSettings(userId, { permissionMode: mode, bypassPermission: mode === 'bypass' });
    logger.info('Set user permission mode', { userId, mode });
  }

  /**
   * Get user's sandbox disabled setting. Returns false (sandbox ON) by default.
   */
  getUserSandboxDisabled(userId: string): boolean {
    return this.settings[userId]?.sandboxDisabled ?? false;
  }

  /**
   * Set user's sandbox disabled setting. Admin-only toggle.
   */
  setUserSandboxDisabled(userId: string, disabled: boolean): void {
    this.patchUserSettings(userId, { sandboxDisabled: disabled });
    logger.info('Set user sandbox disabled', { userId, disabled });
  }

  /**
   * Get user's sandbox-network disabled setting. Returns false (network ON)
   * by default. Any user may toggle this; value is only effective when
   * `sandboxDisabled` is also false.
   */
  getUserNetworkDisabled(userId: string): boolean {
    return this.settings[userId]?.networkDisabled ?? false;
  }

  /**
   * Set user's sandbox-network disabled setting.
   *
   * Applies from the next user turn — in-flight SDK queries are not mutated
   * because sandbox settings are OS-enforced (Seatbelt/bubblewrap) and
   * captured at `query()` init time.
   */
  setUserNetworkDisabled(userId: string, disabled: boolean): void {
    this.patchUserSettings(userId, { networkDisabled: disabled });
    logger.info('Set user network disabled', { userId, disabled });
  }

  /**
   * Whether `key` / `key rotate` may hand this user their llmux client key (for Claude Code / Codex on their own
   * machine). Off unless an admin turned it on — admins included.
   */
  getLlmuxKeyAccess(userId: string): boolean {
    return this.settings[userId]?.llmuxKeyAccess === true;
  }

  /** Admin-only (the dashboard's Claude Code 키 tab). */
  setLlmuxKeyAccess(userId: string, allowed: boolean): void {
    this.patchUserSettings(userId, { llmuxKeyAccess: allowed });
    logger.info('Set llmux key access', { userId, allowed });
  }

  /** A switch-off whose key rotation has not succeeded yet (see {@link UserSettings.llmuxKeyRevokePending}). */
  getLlmuxKeyRevokePending(userId: string): boolean {
    return this.settings[userId]?.llmuxKeyRevokePending === true;
  }

  setLlmuxKeyRevokePending(userId: string, pending: boolean): void {
    if (this.getLlmuxKeyRevokePending(userId) === pending) return;
    this.patchUserSettings(userId, { llmuxKeyRevokePending: pending });
    logger.info('Set llmux key revoke pending', { userId, pending });
  }

  /**
   * Get user's persona setting
   */
  getUserPersona(userId: string): string {
    return this.settings[userId]?.persona ?? 'default';
  }

  /**
   * Set user's persona setting
   */
  setUserPersona(userId: string, persona: string): void {
    this.patchUserSettings(userId, { persona });
    logger.info('Set user persona', { userId, persona });
  }

  /**
   * Get user's default model
   */
  getUserDefaultModel(userId: string): string {
    return this.settings[userId]?.defaultModel ?? DEFAULT_MODEL;
  }

  /**
   * Set user's default model
   */
  setUserDefaultModel(userId: string, model: string): void {
    this.patchUserSettings(userId, { defaultModel: model });
    logger.info('Set user default model', { userId, model });
  }

  /**
   * Get user's default log verbosity
   */
  getUserDefaultLogVerbosity(userId: string): LogVerbosity {
    return this.settings[userId]?.defaultLogVerbosity ?? DEFAULT_LOG_VERBOSITY;
  }

  /**
   * Get user's default log verbosity as bitmask
   */
  getUserLogVerbosityFlags(userId: string): number {
    return getVerbosityFlags(this.getUserDefaultLogVerbosity(userId));
  }

  /**
   * Set user's default log verbosity
   */
  setUserDefaultLogVerbosity(userId: string, verbosity: LogVerbosity): void {
    this.patchUserSettings(userId, { defaultLogVerbosity: verbosity });
    logger.info('Set user default log verbosity', { userId, verbosity });
  }

  /**
   * Get user's compaction threshold (percent, 50–95).
   * Returns `DEFAULT_COMPACT_THRESHOLD` when unset (#617 AC2).
   */
  getUserCompactThreshold(userId: string): number {
    return this.settings[userId]?.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD;
  }

  /** Remove the deprecated persisted percentage after session-token conversion. */
  clearUserCompactThreshold(userId: string): void {
    const settings = this.settings[userId];
    if (!settings || !Object.prototype.hasOwnProperty.call(settings, 'compactThreshold')) return;
    delete settings.compactThreshold;
    settings.lastUpdated = new Date().toISOString();
    this.saveSettings();
    fireSettingsInvalidate(userId);
    logger.info('Cleared legacy user compact threshold', { userId });
  }

  /**
   * Get user's default effort level
   */
  getUserDefaultEffort(userId: string): EffortLevel {
    return this.settings[userId]?.defaultEffort ?? DEFAULT_EFFORT;
  }

  /**
   * Set user's default effort level
   */
  setUserDefaultEffort(userId: string, effort: EffortLevel): void {
    this.patchUserSettings(userId, { defaultEffort: effort });
    logger.info('Set user default effort', { userId, effort });
  }

  /** E4 ④a-2 — may this user make epic tasks. Default `false`. */
  getUserEpicTasks(userId: string): boolean {
    return this.settings[userId]?.epicTasks === true;
  }

  /** E4 ④a-2 — set whether this user may make epic tasks (saved atomically). */
  setUserEpicTasks(userId: string, enabled: boolean): void {
    this.patchUserSettings(userId, { epicTasks: enabled });
    logger.info('Set user epic tasks', { userId, enabled });
  }

  /** Whether this user has projects on the dashboard. Default `false`. */
  getUserProjects(userId: string): boolean {
    return this.settings[userId]?.projects === true;
  }

  /** Set whether this user has projects on the dashboard (saved atomically). */
  setUserProjects(userId: string, enabled: boolean): void {
    this.patchUserSettings(userId, { projects: enabled });
    logger.info('Set user projects', { userId, enabled });
  }

  /** #771 — the user's display language. Default — and any value it does not know — `ko`. */
  getUserDisplayLanguage(userId: string): DisplayLang {
    return displayLangOf(this.settings[userId]?.displayLanguage);
  }

  /**
   * Save the display language. It feeds no system prompt (the model is told
   * with `<display-lang>` once, on the first prompt of a conversation), so
   * like the dashboard's view it drops no cached prompt.
   */
  setUserDisplayLanguage(userId: string, lang: DisplayLang): void {
    const existing = this.settings[userId];
    if (!existing) {
      this.patchUserSettings(userId, { displayLanguage: lang });
      return;
    }
    existing.displayLanguage = lang;
    existing.lastUpdated = new Date().toISOString();
    this.saveSettings();
    logger.info('Set user display language', { userId, lang });
  }

  /**
   * #1535 (RN-3) — the person's default run location: the id of one of their own nodes, or undefined (the main host).
   * Only read on a host with both remote-node switches on (`src/remote-node-placement.ts` checks the node is still the
   * person's own and online for each new card).
   */
  getUserDefaultRunNode(userId: string): string | undefined {
    const nodeId = this.settings[userId]?.defaultRunNode;
    return typeof nodeId === 'string' && nodeId ? nodeId : undefined;
  }

  /**
   * Save the default run location (`undefined` = the main host). No prompt reads it, so no cached prompt is dropped.
   * Saved only on a record that exists, and its approval is left as it is: a record made here would be `accepted`
   * (`patchUserSettings`), and the new-user gate would let the person through without an admin (review round 1 of
   * #1571). False when nothing was saved for that reason (no record).
   */
  setUserDefaultRunNode(userId: string, nodeId: string | undefined): boolean {
    const existing = this.settings[userId];
    if (!existing) {
      if (nodeId) logger.warn('Default run location not saved — the person has no settings record', { userId });
      return false;
    }
    if (nodeId) existing.defaultRunNode = nodeId;
    else delete existing.defaultRunNode;
    existing.lastUpdated = new Date().toISOString();
    this.saveSettings();
    logger.info('Set user default run location', { userId, nodeId: nodeId ?? 'main' });
    return true;
  }

  /** The web dashboard's view (SSOT 2026-11-01). Default — and any value it does not know — `minimal`. */
  getUserDashboardMode(userId: string): DashboardMode {
    return this.settings[userId]?.dashboardMode === 'advanced' ? 'advanced' : 'minimal';
  }

  /**
   * Save the dashboard's view. The view feeds no system prompt, so unlike every
   * other setter it drops no cached prompt (a switch would otherwise rebuild the
   * prompt of each of the user's sessions). A missing record goes through
   * `patchUserSettings` like every setter — the registry refuses an unaccepted
   * user before it gets here.
   */
  setUserDashboardMode(userId: string, mode: DashboardMode): void {
    const existing = this.settings[userId];
    if (!existing) {
      this.patchUserSettings(userId, { dashboardMode: mode });
      return;
    }
    existing.dashboardMode = mode;
    existing.lastUpdated = new Date().toISOString();
    this.saveSettings();
  }

  /** The dashboard's layout plan (.prd/20). Default — and any value it does not know — `'1'`. */
  getUserDashboardPlan(userId: string): DashboardPlan {
    const p = this.settings[userId]?.dashboardPlan;
    return p === '2' || p === '3' ? p : '1';
  }

  /** Save the dashboard's layout plan — like the view mode, no prompt reads it, so no cached prompt is dropped. */
  setUserDashboardPlan(userId: string, plan: DashboardPlan): void {
    const existing = this.settings[userId];
    if (!existing) {
      this.patchUserSettings(userId, { dashboardPlan: plan });
      return;
    }
    existing.dashboardPlan = plan;
    existing.lastUpdated = new Date().toISOString();
    this.saveSettings();
  }

  /** The user's surface layouts (.prd/21), checked on the way out; a stored value that no longer checks is empty. */
  getUserDashboardLayout(userId: string): DashboardLayoutDoc {
    try {
      return normalizeLayoutDoc(this.settings[userId]?.dashboardLayout);
    } catch {
      return { v: 1 };
    }
  }

  /** Save the user's surface layouts (already checked by the registry) — no prompt reads them. */
  setUserDashboardLayout(userId: string, doc: DashboardLayoutDoc): void {
    const existing = this.settings[userId];
    if (!existing) {
      this.patchUserSettings(userId, { dashboardLayout: doc });
      return;
    }
    existing.dashboardLayout = doc;
    existing.lastUpdated = new Date().toISOString();
    this.saveSettings();
  }

  /** E4 ③ — one epic tree's cost limit (USD); a stored value that is not a valid limit reads as the default. */
  getUserEpicCostLimitUsd(userId: string): number {
    const stored = this.settings[userId]?.epicCostLimitUsd;
    try {
      return stored === undefined ? DEFAULT_EPIC_COST_LIMIT_USD : validateEpicCostLimitUsd(stored);
    } catch {
      return DEFAULT_EPIC_COST_LIMIT_USD;
    }
  }

  /** E4 ③ — set one epic tree's cost limit (validated, saved atomically). */
  setUserEpicCostLimitUsd(userId: string, value: number): void {
    const limit = validateEpicCostLimitUsd(value);
    this.patchUserSettings(userId, { epicCostLimitUsd: limit });
    logger.info('Set user epic cost limit', { userId, limit });
  }

  /**
   * Get user's autogoal mode (S2). Default `false`.
   */
  getUserAutoGoalEnabled(userId: string): boolean {
    return this.settings[userId]?.autoGoalEnabled ?? false;
  }

  /**
   * Set user's autogoal mode and return the persisted value.
   */
  setUserAutoGoalEnabled(userId: string, enabled: boolean): void {
    this.patchUserSettings(userId, { autoGoalEnabled: enabled });
    logger.info('Set user autogoal mode', { userId, enabled });
  }

  /**
   * Toggle user's autogoal mode, returning the NEW value.
   */
  toggleUserAutoGoalEnabled(userId: string): boolean {
    const next = !this.getUserAutoGoalEnabled(userId);
    this.setUserAutoGoalEnabled(userId, next);
    return next;
  }

  /**
   * Get user's default goal max-continuations (S4). Undefined ⇒ caller falls
   * back to `DEFAULT_GOAL_MAX_CONTINUATIONS`.
   */
  getUserGoalMaxContinuations(userId: string): number | undefined {
    return this.settings[userId]?.goalMaxContinuations;
  }

  /**
   * Set user's default goal max-continuations (already validated/clamped by
   * {@link validateGoalMaxContinuations}).
   */
  setUserGoalMaxContinuations(userId: string, value: number): void {
    this.patchUserSettings(userId, { goalMaxContinuations: value });
    logger.info('Set user goal max-continuations', { userId, value });
  }

  /**
   * Get user's auto-injected skill names (S-autoskill). Returns a defensive
   * copy so callers can't mutate the stored array. Empty when unset.
   */
  getUserAutoskills(userId: string): string[] {
    const list = this.settings[userId]?.autoskills;
    return Array.isArray(list) ? [...list] : [];
  }

  /**
   * Replace the user's auto-injected skill list wholesale. Order-preserving
   * de-duplication; capped at {@link MAX_AUTOSKILLS} (excess silently dropped
   * from the tail). Persisting fires the system-prompt invalidation hook via
   * `patchUserSettings`, so the next session build re-injects the new set.
   */
  setUserAutoskills(userId: string, skills: string[]): void {
    const deduped = this.dedupeAutoskills(skills);
    this.patchUserSettings(userId, { autoskills: deduped });
    logger.info('Set user autoskills', { userId, skills: deduped });
  }

  /**
   * Add one skill to the user's auto-injected list. No-op (returns false) when
   * already present or the cap is reached. Returns true when the list changed.
   */
  addUserAutoskill(userId: string, skill: string): boolean {
    const current = this.getUserAutoskills(userId);
    if (current.includes(skill)) return false;
    if (current.length >= MAX_AUTOSKILLS) return false;
    this.setUserAutoskills(userId, [...current, skill]);
    return true;
  }

  /**
   * Remove one skill from the user's auto-injected list. Returns true when the
   * list changed (the skill was present), false otherwise.
   */
  removeUserAutoskill(userId: string, skill: string): boolean {
    const current = this.getUserAutoskills(userId);
    if (!current.includes(skill)) return false;
    this.setUserAutoskills(
      userId,
      current.filter((s) => s !== skill),
    );
    return true;
  }

  /** #767 — the user's always-approve list (a copy; oldest first). */
  getUserTrustedInstructors(userId: string): TrustedInstructor[] {
    const list = this.settings[userId]?.trustedInstructors;
    return Array.isArray(list) ? list.map((e) => ({ ...e })) : [];
  }

  /** #767 — is `instructorId` on `ownerId`'s always-approve list? */
  isUserTrustedInstructor(ownerId: string, instructorId: string): boolean {
    const list = this.settings[ownerId]?.trustedInstructors;
    return Array.isArray(list) && list.some((e) => e?.userId === instructorId);
  }

  /**
   * #767 — replace the always-approve list (the dashboard settings write
   * removes people this way). Malformed and duplicate entries are dropped, the
   * owner never trusts themself, and the list is capped.
   */
  setUserTrustedInstructors(userId: string, list: TrustedInstructor[]): void {
    const seen = new Set<string>();
    const out: TrustedInstructor[] = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const id = raw && typeof raw.userId === 'string' ? raw.userId.trim() : '';
      if (!id || id.length > 64 || id === userId || seen.has(id)) continue;
      seen.add(id);
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 100) : undefined;
      const addedAt = typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now();
      out.push({ userId: id, ...(name ? { name } : {}), addedAt });
      if (out.length >= MAX_TRUSTED_INSTRUCTORS) break;
    }
    this.patchUserSettings(userId, { trustedInstructors: out });
    logger.info('Set trusted instructors', { userId, count: out.length });
  }

  /**
   * #767 — put one person on the always-approve list ("해당 사람의 지시 항상
   * 승인"). Returns false (and changes nothing) when already there, the owner
   * themself, or the list is full.
   */
  addUserTrustedInstructor(userId: string, entry: { userId: string; name?: string }): boolean {
    const current = this.getUserTrustedInstructors(userId);
    if (!entry?.userId || entry.userId === userId) return false;
    if (current.some((e) => e.userId === entry.userId)) return false;
    if (current.length >= MAX_TRUSTED_INSTRUCTORS) return false;
    this.setUserTrustedInstructors(userId, [
      ...current,
      { userId: entry.userId, ...(entry.name ? { name: entry.name } : {}), addedAt: Date.now() },
    ]);
    return true;
  }

  /** Order-preserving de-dup + cap helper for autoskill writes. */
  private dedupeAutoskills(skills: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of skills) {
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= MAX_AUTOSKILLS) break;
    }
    return out;
  }

  /**
   * Get user's thinking enabled setting (adaptive reasoning)
   */
  getUserThinkingEnabled(userId: string): boolean {
    return this.settings[userId]?.thinkingEnabled ?? DEFAULT_THINKING_ENABLED;
  }

  /**
   * Get user's show thinking setting (display thinking in Slack)
   */
  getUserShowThinking(userId: string): boolean {
    return this.settings[userId]?.showThinking ?? DEFAULT_SHOW_THINKING;
  }

  /**
   * Get user's UI theme. Returns stored theme or DEFAULT_THEME.
   * Automatically migrates legacy A-L themes to 3-tier system.
   */
  getUserSessionTheme(userId: string): SessionTheme {
    const stored = this.settings[userId]?.sessionTheme;
    if (!stored) return DEFAULT_THEME;
    return migrateLegacyTheme(stored);
  }

  /**
   * Set user's UI theme. Pass undefined to reset to default.
   */
  setUserSessionTheme(userId: string, theme: SessionTheme | undefined): void {
    this.patchUserSettings(userId, { sessionTheme: theme } as Partial<UserSettings>);
    logger.info('Set user session theme', { userId, theme: theme ?? 'default' });
  }

  /**
   * Resolve theme input string to SessionTheme or 'reset' (to clear override).
   * Accepts: 'default', 'compact', 'minimal', legacy letters A-L, full names.
   */
  resolveThemeInput(input: string): SessionTheme | 'reset' | null {
    const trimmed = input.trim().toLowerCase();
    // Reset keywords
    if (trimmed === 'reset' || trimmed === 'auto') return 'reset';
    // Direct 3-tier name match
    if (SESSION_THEMES.includes(trimmed as SessionTheme)) return trimmed as SessionTheme;
    // Full display name match
    for (const [key, name] of Object.entries(THEME_NAMES)) {
      if (name.toLowerCase() === trimmed) return key as SessionTheme;
    }
    // Legacy letter migration
    const upper = input.toUpperCase().trim();
    if (upper.length === 1 && upper >= 'A' && upper <= 'L') {
      return migrateLegacyTheme(upper);
    }
    return null;
  }

  /**
   * Patch notification settings for a user.
   * Merges the patch into existing notification settings.
   */
  patchNotification(userId: string, patch: Partial<NotificationSettings>): void {
    const existing = this.settings[userId]?.notification ?? {};
    this.patchUserSettings(userId, {
      notification: { ...existing, ...patch },
    } as Partial<UserSettings>);
    // Mask sensitive fields in log output
    const safePatch = { ...patch };
    if (safePatch.webhookUrl) {
      safePatch.webhookUrl = maskUrl(safePatch.webhookUrl);
    }
    logger.info('Updated notification settings', { userId, patch: safePatch });
  }

  /**
   * Resolve verbosity input string to LogVerbosity
   */
  resolveVerbosityInput(input: string): LogVerbosity | null {
    const normalized = input.toLowerCase().trim();
    return VERBOSITY_NAMES.includes(normalized as LogVerbosity) ? (normalized as LogVerbosity) : null;
  }

  /**
   * Validate and normalize effort input. Returns null for unknown values.
   */
  resolveEffortInput(input: string): EffortLevel | null {
    const normalized = input.toLowerCase().trim();
    return EFFORT_LEVELS.includes(normalized as EffortLevel) ? (normalized as EffortLevel) : null;
  }

  /**
   * Parse and resolve model input, keeping the REASON a value did not resolve.
   *
   * `string | null` cannot express the difference between the two failures a
   * model-set surface has to render differently:
   *   - `unknown` — a typo. "Unknown model, here are the aliases" is right.
   *   - `rejected` — a spelling that looks plausible but must never be routed
   *     (`grok-4.6[1m]`: llmux forwards grok ids verbatim, so it would reach
   *     xAI as a nonexistent model). Showing the alias dump here would read as
   *     "you misspelled it" and hide that the id is fake, so the refusal and
   *     its `suggestedModel` are carried out to the caller instead.
   *
   * Resolution order: refusal/canonical policy (model-profile) → static
   * allow-list → static aliases → llmux catalog overlay.
   */
  resolveModelInputDetailed(input: string): ModelInputResolution {
    const normalized = typeof input === 'string' ? input.toLowerCase().trim() : '';
    if (normalized.length === 0) return { status: 'unknown' };

    // Canonical policy first: it owns both the refusals and the exact-id set
    // the profile resolver declares, so no later tier can override a refusal.
    const compatibility = resolveModelInputCompatibility(normalized);
    if (compatibility) {
      return isRejectedModelInput(compatibility)
        ? {
            status: 'rejected',
            rejectedReason: compatibility.rejectedReason,
            suggestedModel: compatibility.suggestedModel,
          }
        : { status: 'accepted', modelId: compatibility.modelId };
    }

    if (AVAILABLE_MODELS.includes(normalized as ModelId)) {
      return { status: 'accepted', modelId: normalized };
    }

    const alias = MODEL_ALIASES[normalized];
    if (alias) return { status: 'accepted', modelId: alias };

    // llmux model-catalog overlay: catalog ids + catalog aliases (e.g.
    // `grok` → `grok-4.5`). Static ids/aliases above always win.
    const catalogResolved = modelCatalog.resolveInput(normalized);
    if (catalogResolved) return { status: 'accepted', modelId: catalogResolved };
    return { status: 'unknown' };
  }

  /**
   * Parse and resolve model input (handle aliases). Thin projection of
   * {@link resolveModelInputDetailed} for the many call sites that only need
   * "did it resolve?" — both failure kinds collapse to `null` here.
   */
  resolveModelInput(input: string): string | null {
    const resolved = this.resolveModelInputDetailed(input);
    return resolved.status === 'accepted' ? resolved.modelId : null;
  }

  /**
   * Like {@link resolveModelInputDetailed}, but on a cache miss asks llmux for
   * a FRESH catalog (forced fetch, 5s-throttled) and retries once before
   * giving up. This makes models llmux already serves — but the local snapshot
   * does not know yet — usable immediately instead of erroring until the next
   * TTL revalidation.
   *
   * A REJECTED input never triggers the refresh: the id is refused on a
   * property of llmux's own routing, so no catalog answer could make it valid,
   * and re-fetching would only add latency to a certain "no".
   */
  async resolveModelInputDetailedWithRefresh(input: string): Promise<ModelInputResolution> {
    const first = this.resolveModelInputDetailed(input);
    if (first.status !== 'unknown') return first;
    if (typeof input !== 'string' || input.trim().length === 0) return first;
    await modelCatalog.refresh(undefined, { force: true });
    return this.resolveModelInputDetailed(input);
  }

  /**
   * {@link resolveModelInputDetailedWithRefresh} projected to `string | null`
   * (typos must NOT be persisted into defaults/sessions/crons).
   */
  async resolveModelInputWithRefresh(input: string): Promise<string | null> {
    const resolved = await this.resolveModelInputDetailedWithRefresh(input);
    return resolved.status === 'accepted' ? resolved.modelId : null;
  }

  /**
   * Get display name for a model.
   *
   * Covers every entry in AVAILABLE_MODELS. The `[1m]` variants append
   * `" (1M)"` so users can tell them apart in the Slack UI.
   */
  getModelDisplayName(model: string): string {
    switch (model) {
      case 'claude-fable-5-2':
        return 'Fable 5.2';
      case 'claude-fable-5-2[1m]':
        return 'Fable 5.2 (1M)';
      case 'claude-fable-5-1':
        return 'Fable 5.1';
      case 'claude-fable-5-1[1m]':
        return 'Fable 5.1 (1M)';
      case 'claude-fable-5':
        // Plain label: "(1M)" is reserved for the spelling that actually
        // carries the 1M profile + 750k default (`claude-fable-5[1m]`), so the
        // two entries in the picker are distinguishable at a glance.
        return 'Fable 5';
      case 'claude-fable-5[1m]':
        return 'Fable 5 (1M)';
      case 'claude-opus-5-6':
        return 'Opus 5.6';
      case 'claude-opus-5-6[1m]':
        return 'Opus 5.6 (1M)';
      case 'claude-opus-5-5':
        return 'Opus 5.5';
      case 'claude-opus-5-5[1m]':
        return 'Opus 5.5 (1M)';
      case 'claude-opus-5':
        return 'Opus 5';
      case 'claude-opus-5[1m]':
        return 'Opus 5 (1M)';
      case 'claude-opus-4-8':
        return 'Opus 4.8';
      case 'claude-opus-4-8[1m]':
        return 'Opus 4.8 (1M)';
      case 'claude-opus-4-7':
        return 'Opus 4.7';
      case 'claude-opus-4-7[1m]':
        return 'Opus 4.7 (1M)';
      case 'claude-opus-4-6':
        return 'Opus 4.6';
      case 'claude-opus-4-6[1m]':
        return 'Opus 4.6 (1M)';
      case 'claude-sonnet-5-6':
        return 'Sonnet 5.6';
      case 'claude-sonnet-5-6[1m]':
        return 'Sonnet 5.6 (1M)';
      case 'claude-sonnet-5-5':
        return 'Sonnet 5.5';
      case 'claude-sonnet-5-5[1m]':
        return 'Sonnet 5.5 (1M)';
      case 'claude-haiku-5-5':
        return 'Haiku 5.5';
      case 'claude-haiku-5-5[1m]':
        return 'Haiku 5.5 (1M)';
      case 'claude-sonnet-4-6':
        return 'Sonnet 4.6';
      case 'claude-sonnet-4-6[1m]':
        return 'Sonnet 4.6 (1M)';
      case 'claude-sonnet-4-5-20250929':
        return 'Sonnet 4.5';
      case 'claude-opus-4-5-20251101':
        return 'Opus 4.5';
      case 'claude-haiku-4-5-20251001':
        return 'Haiku 4.5';
      case 'gpt-5.6-sol':
        // Flagship tier (llmux codex backend); 372k context window per the
        // openai/codex model catalog.
        return 'GPT-5.6 Sol (372k)';
      case 'gpt-5.6-sol[1m]':
        // 1M opt-in of the flagship — a distinct profile (977k blocking limit,
        // 600k auto-compact), not a bigger label on the 372k one.
        return 'GPT-5.6 Sol (1M)';
      case 'grok-4.7':
        // The representative grok (llmux pin since 2026-09-23); declared
        // statically like 4.6 so the label survives a catalog-less cold start.
        return 'Grok 4.7 (500k)';
      case 'grok-4.6':
        // Declared statically so the label survives a cold start with no llmux
        // catalog snapshot; 500k window / 450k auto-compact (model-profile.ts).
        return 'Grok 4.6 (500k)';
      case 'gpt-5.6-terra':
        // Mid tier — same 372k catalog window, half the price of sol.
        return 'GPT-5.6 Terra (372k)';
      case 'gpt-6-luna':
        // Generation 6 budget tier (llmux codex backend); 272k catalog window.
        return 'GPT-6 Luna (272k)';
      case 'gpt-6-luna[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6 Luna (1M)';
      case 'gpt-5.6-luna':
        // Budget tier — same 372k catalog window.
        return 'GPT-5.6 Luna (372k)';
      case 'gpt-6-astra':
        // gpt-6 generation (llmux codex backend); 272k catalog window,
        // 240k auto-compact (model-profile.ts).
        return 'GPT-6 Astra (272k)';
      case 'gpt-6-astra[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6 Astra (1M)';
      case 'gpt-6.1-sol':
        // Generation 6.1 sol (llmux codex backend); 500k catalog window since
        // 2026-11-17 (was 272k), 450k auto-compact (model-profile.ts).
        return 'GPT-6.1 Sol (500k)';
      case 'gpt-6.1-sol[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6.1 Sol (1M)';
      case 'gpt-6.1-terra':
        // Generation 6.1 mid tier (llmux codex backend); 500k catalog window,
        // 450k auto-compact (model-profile.ts).
        return 'GPT-6.1 Terra (500k)';
      case 'gpt-6.1-terra[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6.1 Terra (1M)';
      case 'gpt-6.2-sol':
        // Newest sol generation (llmux codex backend); 500k catalog window,
        // 450k auto-compact (model-profile.ts).
        return 'GPT-6.2 Sol (500k)';
      case 'gpt-6.2-sol[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6.2 Sol (1M)';
      case 'gpt-6.2-astra':
        // Generation 6.2 astra (llmux codex backend); 272k catalog window,
        // 240k auto-compact (model-profile.ts).
        return 'GPT-6.2 Astra (272k)';
      case 'gpt-6.2-astra[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6.2 Astra (1M)';
      case 'gpt-6.3-astra':
        // Newest astra generation (llmux codex backend); 272k catalog window,
        // 240k auto-compact (model-profile.ts).
        return 'GPT-6.3 Astra (272k)';
      case 'gpt-6.3-astra[1m]':
        // Shared GPT [1m] policy: 1M window, 977k SDK block, 600k auto-compact.
        return 'GPT-6.3 Astra (1M)';
      default:
        // llmux model-catalog overlay — catalog models carry their llmux
        // display name (e.g. `grok-4.5` → "Grok 4.5"); anything else echoes
        // the raw id (unchanged fallback behavior).
        return modelCatalog.getDisplayName(model) ?? model;
    }
  }

  /**
   * Get all settings for a user
   */
  getUserSettings(userId: string): UserSettings | undefined {
    return this.settings[userId];
  }

  /**
   * Ensure a user settings record exists.
   * Creates default settings if the user doesn't have any.
   * Used during onboarding completion/skip to mark 'already onboarded' state.
   * @param userId - Slack user ID
   * @param slackName - Optional Slack display name to store
   * @returns The user settings (created or existing)
   */
  ensureUserExists(userId: string, slackName?: string): UserSettings {
    const existing = this.settings[userId];
    if (existing) {
      // Update slackName if provided and different
      if (slackName && existing.slackName !== slackName) {
        existing.slackName = slackName;
        existing.lastUpdated = new Date().toISOString();
        this.saveSettings();
        logger.debug('Updated slackName for existing user', { userId, slackName });
      }
      return existing;
    }

    // Create new settings with defaults (accepted=true for ensureUserExists — called after onboarding)
    const newSettings: UserSettings = {
      userId,
      defaultDirectory: '',
      bypassPermission: false,
      persona: 'default',
      defaultModel: DEFAULT_MODEL,
      lastUpdated: new Date().toISOString(),
      slackName,
      accepted: true,
    };

    this.settings[userId] = newSettings;
    this.saveSettings();
    logger.info('Created user settings via ensureUserExists', { userId, slackName });

    return newSettings;
  }

  /**
   * Create a pending user record (accepted=false).
   * Used when a new user messages the bot before admin approval.
   */
  createPendingUser(userId: string, slackName?: string): UserSettings {
    const existing = this.settings[userId];
    if (existing) return existing;

    const newSettings: UserSettings = {
      userId,
      defaultDirectory: '',
      bypassPermission: false,
      persona: 'default',
      defaultModel: DEFAULT_MODEL,
      lastUpdated: new Date().toISOString(),
      slackName,
      accepted: false,
    };

    this.settings[userId] = newSettings;
    this.saveSettings();
    logger.info('Created pending user', { userId, slackName });
    return newSettings;
  }

  /**
   * Accept a user (set accepted=true with admin info).
   * Creates the user record if it doesn't exist.
   */
  acceptUser(userId: string, adminUserId: string): void {
    this.patchUserSettings(userId, {
      accepted: true,
      acceptedBy: adminUserId,
      acceptedAt: new Date().toISOString(),
    });
    logger.info('User accepted', { userId, acceptedBy: adminUserId });
  }

  /**
   * Accept or remove a pending user — on disk, or not at all. A write that
   * fails restores the record and throws, so an admin's answer is reported only
   * once it is persisted (#622).
   */
  settlePendingUser(userId: string, adminUserId: string, accept: boolean): void {
    const before = this.settings[userId];
    if (!before) throw new Error(`No pending user ${userId}`);
    const snapshot: UserSettings = JSON.parse(JSON.stringify(before));
    if (accept) {
      Object.assign(before, {
        accepted: true,
        acceptedBy: adminUserId,
        acceptedAt: new Date().toISOString(),
        lastUpdated: new Date().toISOString(),
      });
    } else {
      delete this.settings[userId];
    }
    try {
      atomicWriteJson(this.settingsFile, this.settings);
    } catch (error) {
      this.settings[userId] = snapshot;
      throw error;
    }
    fireSettingsInvalidate(userId);
    logger.info(accept ? 'User accepted' : 'Removed user settings', { userId, by: adminUserId });
  }

  /**
   * Check if a user is accepted.
   */
  isUserAccepted(userId: string): boolean {
    return this.settings[userId]?.accepted === true;
  }

  /**
   * Get all user settings as an array.
   */
  getAllUsers(): UserSettings[] {
    return Object.values(this.settings);
  }

  /**
   * Remove user's settings
   */
  removeUserSettings(userId: string): boolean {
    if (this.settings[userId]) {
      delete this.settings[userId];
      this.saveSettings();
      logger.info('Removed user settings', { userId });
      return true;
    }
    return false;
  }

  /**
   * List all users with settings
   */
  listUsers(): string[] {
    return Object.keys(this.settings);
  }
}

// Singleton instance
export const userSettingsStore = new UserSettingsStore();
