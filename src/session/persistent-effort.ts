/**
 * The `persistent` effort level on every model (2026-12-14).
 *
 * On a model whose llmux catalog menu lists `persistent` (gpt-6.3-astra, llmux #349) it is Codex's own persistent
 * mode: the session names it to llmux in the `x-llmux-effort` header and llmux adds Codex's per-turn persistent
 * instructions to every request (`build-stream-options.ts`). Every other model runs it too: its strongest SDK level,
 * with the same instructions and deadline ({@link persistentModeBlock}) at the end of a turn's opening user message —
 * where Codex puts them. Not in the system prompt: the CLI records a conversation's first system prompt and replays
 * it. A user message stays in the conversation the SDK replays, so the block is sent as Codex's world state sends it —
 * when the conversation may not have it or its deadline moved — and taken back when the session leaves the mode
 * ({@link persistentTurnNotice}).
 *
 * Pure — no catalog, no I/O — so the menu code, the dashboard, the stream options and the handler share one definition.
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
  // On a 12-hour boundary: whole hour, so the ISO form's seconds are zero.
  const deadline = new Date(nowMs - (nowMs % REFRESH_MS) + BUDGET_MS);
  return `${deadline.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** The block a model without Codex's mode gets at the end of a turn's opening user message. */
export function persistentModeBlock(nowMs: number): string {
  return `<persistent_mode>\n${PERSISTENT_TURN_INSTRUCTIONS}\n\nThe task deadline is ${persistentDeadline(nowMs)}.\n</persistent_mode>`;
}

/** What takes the block back when the session leaves persistent mode (the conversation still holds the block). */
export const PERSISTENT_OFF_NOTICE =
  '<persistent_mode>\nPersistent mode is off: the earlier persistent-mode instructions and task deadline no longer apply.\n</persistent_mode>';

/** How a turn runs `persistent`: Codex's own mode (llmux), this module's block, or not at all. */
export type PersistentMode = 'native' | 'emulated' | 'off';

/**
 * What the session's SDK conversation was last told about persistent mode, and at which compaction epoch: the block
 * with its deadline (`deadline` set — in force), or the note taking it back (`deadline` absent).
 */
export interface PersistentNoticeMark {
  deadline?: string;
  sessionId: string;
  epoch: number;
  /**
   * A rollback (or compaction) on a turn that sent nothing — Codex's own mode — or a damaged saved deadline left it
   * unknown what the conversation holds: the next off or emulated turn says its piece again.
   */
  stale?: boolean;
}

export interface PersistentTurnNoticeInput {
  mode: PersistentMode;
  mark: PersistentNoticeMark | undefined;
  /** The SDK conversation the turn resumes (undefined: a new one). */
  sessionId: string | undefined;
  /** The session's compaction count — a compaction may have summarized the block (or the note) away, or kept it. */
  epoch: number;
  /** A rollback was applied to this turn — it may have cut the block (or the note) away, or kept it. */
  rewound: boolean;
  nowMs: number;
}

/**
 * What this turn appends to its opening user message, and what becomes of the mark once the CLI takes the turn
 * (`{ deadline }`: the block is in force; `{}`: taken back; `null`: forget it — another conversation; `'unchanged'`).
 *
 * A compaction or a rollback leaves it unknown what of the conversation survived. So it never proves the block gone,
 * nor a note gone or kept: a persistent turn after one sends the block again, an off turn after one says again that
 * persistent mode is off (review round 2 of #1661).
 */
export function persistentTurnNotice(input: PersistentTurnNoticeInput): {
  tail?: string;
  mark: { deadline?: string; stale?: boolean } | null | 'unchanged';
} {
  const { mode, mark, nowMs } = input;
  const sameConversation = !!mark && input.sessionId !== undefined && mark.sessionId === input.sessionId;
  const intact = sameConversation && mark.epoch === input.epoch && !input.rewound && !mark.stale;
  if (mode === 'emulated') {
    const deadline = persistentDeadline(nowMs);
    if (intact && mark.deadline === deadline) return { mark: 'unchanged' };
    return { tail: persistentModeBlock(nowMs), mark: { deadline } };
  }
  if (!mark) return { mark: 'unchanged' };
  // Another conversation (or a new one): nothing it was told is replayed here.
  if (!sameConversation) return { mark: null };
  // Codex's own mode: llmux adds Codex's instructions to every request; a block of ours stays tracked, so a later
  // switch off still takes it back — stale after a rollback or compaction this turn says nothing about (round 4).
  if (mode === 'native') {
    if (intact || mark.stale) return { mark: 'unchanged' };
    return { mark: { ...(mark.deadline !== undefined ? { deadline: mark.deadline } : {}), stale: true } };
  }
  // Off: take the block back while it is in force, or again when a compaction or rollback may have cut the note.
  if (mark.deadline !== undefined || !intact) return { tail: PERSISTENT_OFF_NOTICE, mark: {} };
  return { mark: 'unchanged' };
}

/** A stored mark as it was saved, or undefined when it names no conversation (nothing of it can be replayed). */
export function sanitizePersistentNotice(value: unknown): PersistentNoticeMark | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { deadline, sessionId, epoch, stale } = value as Record<string, unknown>;
  if (typeof sessionId !== 'string' || typeof epoch !== 'number') return undefined;
  const staleMark = stale === true ? { stale: true } : {};
  if (deadline === undefined) return { sessionId, epoch, ...staleMark };
  if (typeof deadline === 'string') return { deadline, sessionId, epoch, ...staleMark };
  // A damaged deadline in a known conversation: the block may be in it (review round 4 of #1661).
  return { sessionId, epoch, stale: true };
}
