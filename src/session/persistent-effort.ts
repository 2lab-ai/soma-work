/**
 * The `persistent` effort level on every model (2026-12-14).
 *
 * On a model whose llmux catalog menu lists `persistent` (gpt-6.3-astra, llmux #349) it is Codex's own persistent
 * mode: the session names it to llmux in the `x-llmux-effort` header and llmux sends Codex `disabled` plus Codex's
 * per-turn persistent instructions (`build-stream-options.ts`). Every other model runs it too: its strongest SDK
 * level, with the same instructions and deadline at the end of the turn's system prompt ({@link persistentModeBlock}).
 *
 * Pure — no catalog, no I/O — so the menu code, the dashboard and the stream options share one definition.
 */

import { EFFORT_LEVELS, type EffortLevel, SDK_EFFORT_LEVELS } from 'soma-lib';

export const PERSISTENT_EFFORT = 'persistent' satisfies EffortLevel;

/** `levels` with `persistent` added (every model runs it), in `EFFORT_LEVELS` order. */
export function withPersistent(levels: readonly EffortLevel[]): EffortLevel[] {
  const set = new Set<EffortLevel>([...levels, PERSISTENT_EFFORT]);
  return EFFORT_LEVELS.filter((level) => set.has(level));
}

/** What a model without a catalog menu runs: the SDK levels and `persistent` — never `ultra`. */
export const MENU_LESS_EFFORTS: readonly EffortLevel[] = withPersistent(SDK_EFFORT_LEVELS);

/**
 * Codex's persistent turn instructions, as llmux sends them on gpt-6.3 (llmux `src/provider/codex.rs`
 * `PERSISTENT_TURN_INSTRUCTIONS` — openai/codex models.json `persistent_turn_budget`; the last sentence names a shell
 * command instead of Codex's `clock.curr_time` tool). Keep the two copies the same.
 */
const PERSISTENT_TURN_INSTRUCTIONS = [
  '# Instructions',
  '',
  'Be extremely persistent. Use your 24-hour time budget fully to produce the best answer you can. ' +
    'Keep improving and verifying your work before submitting your final answer.',
  '',
  'Before ending your turn, ask yourself what you would do next if the user simply replied ' +
    '“keep going.” If that would meaningfully improve, complete, or verify the requested ' +
    'result and is within scope, do it now and reassess.',
  '',
  'You will be given a deadline to complete your task. Make sure to be as thorough as possible ' +
    'within that time budget. You can check the current time with a shell command such as ' +
    '`date -u` after long periods of thinking.',
].join('\n');

/** Codex's budget (24 h) and its renewal step (12 h) — llmux's numbers. */
const BUDGET_MS = 24 * 3_600_000;
const REFRESH_MS = 12 * 3_600_000;

/**
 * The deadline a persistent turn is given: 24 h after the start of the current 12-hour UTC window, in Codex's format
 * (`%Y-%m-%d %H:%M:%S UTC`). Always 12–24 h away, and the text changes only twice a day — the same rule llmux applies
 * on gpt-6.3, so both paths name the same deadline.
 */
export function persistentDeadline(nowMs: number): string {
  const deadline = new Date(nowMs - (nowMs % REFRESH_MS) + BUDGET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${deadline.getUTCFullYear()}-${pad(deadline.getUTCMonth() + 1)}-${pad(deadline.getUTCDate())} ` +
    `${pad(deadline.getUTCHours())}:00:00 UTC`
  );
}

/** The block a model without Codex's mode gets at the end of the turn's system prompt. */
export function persistentModeBlock(nowMs: number): string {
  return `<persistent_mode>\n${PERSISTENT_TURN_INSTRUCTIONS}\n\nThe task deadline is ${persistentDeadline(nowMs)}.\n</persistent_mode>`;
}
