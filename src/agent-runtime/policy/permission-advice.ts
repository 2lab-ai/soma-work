/**
 * What a permission prompt gets: an answer at once, or the person — with the AI's advice.
 *
 * Two calls of the CLI's reach the prompt tool: one the policy hook put to the person (`ask`), and one the hook let
 * pass that the CLI stops on its own. The CLI's delete checks (`rm -f *`, `rm -f $OUT/*.log`, a script it cannot read in
 * full) hold in `bypassPermissions` too, whatever the hook answered (measured on 2.1.354, Z 2026-12-31). For the second
 * kind the policy has already spoken, so {@link settlePermissionPrompt} answers it by the turn's mode instead of asking
 * a person who chose not to be asked. The hook leaves a record of exactly the Bash call it let pass
 * ({@link PermissionAdviceBoard.pass}); without one the call goes to the person.
 *
 * SSOT 2026-11-02 T2 — the AI's advice reaches every prompt the person sees.
 *
 * Two places see one escalated call, in the same process: the PreToolUse
 * policy hook, which asked the guardian (`SafetyClassifier`) and got `ask`,
 * and then the permission prompt tool the SDK calls for that `ask`. The hook
 * leaves the guardian's advice here, keyed by the session, the tool and the
 * input; the prompt takes it. One guardian call per escalation, and the card
 * shows the same judgement the hook acted on.
 *
 * A prompt nothing escalated (legacy mode asks for every tool) finds nothing
 * here and asks the guardian itself, within a time limit. A guardian that
 * fails, is too slow, or is not wired gives no advice (null): the prompt still
 * goes out, saying the AI gave none. Advice on a prompt never decides anything —
 * the person does; a `deny` only makes the answer path ask them twice.
 */

import { createHash } from 'node:crypto';
import type { SafeguardFlagInfo } from '@soma/common/safeguard';
import type { PermissionAdvice } from 'somalib/permission/shared-store';
import type { PermissionMode } from './permission-mode';
import type { SafetyClassifier, SafetyVerdict } from './safety-classifier';

/** How long an escalation's advice waits for its prompt. The SDK calls the prompt right after the hook. */
const ADVICE_TTL_MS = 10 * 60 * 1000;
/** Entries kept at most; the oldest go first. A prompt takes its own at once, so this only bounds leftovers. */
const ADVICE_MAX_ENTRIES = 500;
/** Calls the hook let pass, kept at most: nearly none gets a prompt, so the oldest go. An evicted one is asked. */
const PASS_MAX_ENTRIES = 1_000;
/** How long a prompt waits for the guardian when nothing left advice for it. */
export const ADVICE_TIMEOUT_MS = 30_000;

/** JSON with object keys in a fixed order, so equal inputs give equal keys. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  // Keys whose value is undefined are dropped, as JSON drops them (the prompt's input crossed a JSON boundary).
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

function adviceKey(scope: string, toolName: string, input: unknown): string {
  return `${scope}\u0000${toolName}\u0000${stableStringify(input ?? {})}`;
}

/** What the policy hook knew of a call it let pass. */
export interface PolicyPass {
  /** Who let it pass: the policy alone, or the guardian it asked. */
  readonly by: 'policy' | 'guardian';
  /** The directory the command runs in and whether the OS sandbox holds it — for a guardian asked at the prompt. */
  readonly cwd?: string;
  readonly sandboxed?: boolean;
}

/** One call: its session, tool and input, as a digest (a command can be long, and the board keeps many). */
function callDigest(scope: string, toolName: string, input: unknown): string {
  return createHash('sha256')
    .update(adviceKey(scope, toolName, input))
    .digest('hex');
}

export class PermissionAdviceBoard {
  /** Per call key, oldest first: two identical calls escalated at once each keep their own advice. */
  private readonly entries = new Map<string, Array<{ advice: PermissionAdvice | null; at: number }>>();
  private size = 0;
  /** The calls the hook let pass, by session and tool use id, oldest first. */
  private readonly passes = new Map<string, { call: string; pass: PolicyPass; at: number }>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? ADVICE_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Leave the guardian's advice (null = it gave none) for the prompt of this call. */
  put(scope: string, toolName: string, input: unknown, advice: PermissionAdvice | null): void {
    const key = adviceKey(scope, toolName, input);
    const queue = this.entries.get(key) ?? [];
    // Re-inserted at the end, so the Map's order stays oldest-touched first.
    this.entries.delete(key);
    queue.push({ advice, at: this.now() });
    this.entries.set(key, queue);
    this.size += 1;
    while (this.size > ADVICE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.size -= this.entries.get(oldest)?.length ?? 0;
      this.entries.delete(oldest);
    }
  }

  /** The oldest advice left for this call, once; undefined when none was left (or it is too old). */
  take(scope: string, toolName: string, input: unknown): { advice: PermissionAdvice | null } | undefined {
    const key = adviceKey(scope, toolName, input);
    const queue = this.entries.get(key);
    if (!queue) return undefined;
    const now = this.now();
    while (queue.length > 0) {
      const hit = queue.shift() as { advice: PermissionAdvice | null; at: number };
      this.size -= 1;
      if (now - hit.at <= this.ttlMs) {
        if (queue.length === 0) this.entries.delete(key);
        return { advice: hit.advice };
      }
    }
    this.entries.delete(key);
    return undefined;
  }

  /** The policy hook let exactly this call pass: a prompt the CLI still raises for it has the policy's answer. */
  pass(scope: string, toolUseId: string, toolName: string, input: unknown, pass: PolicyPass): void {
    this.forgetPass(scope, toolUseId);
    const call = callDigest(scope, toolName, input);
    this.passes.set(`${scope}\u0000${toolUseId}`, { call, pass, at: this.now() });
    if (this.passes.size > PASS_MAX_ENTRIES) {
      const oldest = this.passes.keys().next().value;
      if (oldest !== undefined) this.passes.delete(oldest);
    }
  }

  /** The hook judges this id (again): what was recorded under it no longer holds. */
  forgetPass(scope: string, toolUseId: string): void {
    this.passes.delete(`${scope}\u0000${toolUseId}`);
  }

  /** The hook's record of this call — the same tool and input, not only the id — once; undefined when it has none. */
  takePass(scope: string, toolUseId: string, toolName: string, input: unknown): PolicyPass | undefined {
    const hit = this.passes.get(`${scope}\u0000${toolUseId}`);
    if (!hit || hit.call !== callDigest(scope, toolName, input)) return undefined;
    this.forgetPass(scope, toolUseId);
    return this.now() - hit.at <= this.ttlMs ? hit.pass : undefined;
  }
}

/** The process's board: the policy hook writes it, the permission prompt reads it. */
export const permissionAdviceBoard = new PermissionAdviceBoard();

export interface SettlePermissionPromptArgs {
  board: PermissionAdviceBoard;
  /** The session key the policy hook used (`ExecutionContext.sessionKey`). */
  scope: string;
  /** The turn's permission mode — the one the policy hook judged by. */
  mode: PermissionMode;
  toolName: string;
  /** The call's id, as the hook saw it. Absent: nothing can be matched, so the person is asked. */
  toolUseId?: string;
  input: unknown;
  /** The session's user (the guardian is told its sandbox root). */
  user: string;
  cwd?: string;
  model?: string;
  /** Dangerous-rule ids the call matched, if any. */
  matchedRuleIds?: readonly string[];
  classifier?: SafetyClassifier;
  timeoutMs?: number;
  /** The turn's abort: ends the wait and the guardian call at once. */
  signal?: AbortSignal;
  /**
   * Anthropic's safeguards blocked the guardian call (#904): the caller halts
   * the session — only an admin may let it go on. The prompt gets no advice.
   */
  onSafeguardFlag?: (flag: SafeguardFlagInfo) => void;
}

/** What becomes of one prompt: the call runs now, or the person is asked and sees `advice` (null: the AI gave none). */
export type PermissionPromptSettlement =
  | { decision: 'allow'; reason: string }
  | { decision: 'ask'; advice: PermissionAdvice | null };

/**
 * Settle one prompt the CLI raised — never throws.
 *
 * A call the policy hook let pass runs with no person when the turn's mode says so:
 *   • `bypass` — always (the mode the user chose: nothing is asked).
 *   • `auto`   — when the guardian judges it safe: at the hook already, or now (the static rules saw nothing, but the
 *     CLI stopped it). What the AI shows green is what runs.
 * Everything else goes to the person: `legacy` (that mode asks for every tool), a call the hook escalated, a call it
 * has no record of, and an `auto` call the guardian advised against or gave no answer on.
 */
export async function settlePermissionPrompt(args: SettlePermissionPromptArgs): Promise<PermissionPromptSettlement> {
  const { board, scope, toolName, toolUseId, mode } = args;
  const passed = toolUseId === undefined ? undefined : board.takePass(scope, toolUseId, toolName, args.input);
  if (passed && mode === 'bypass') return { decision: 'allow', reason: 'bypass: the policy allowed this call' };
  if (passed?.by === 'guardian' && mode === 'auto') {
    return { decision: 'allow', reason: 'auto: the guardian cleared this call at the hook' };
  }
  const left = passed ? undefined : board.take(scope, toolName, args.input);
  if (left) return { decision: 'ask', advice: left.advice };
  const verdict = await askGuardian(args, passed);
  if (passed && mode === 'auto' && verdict?.verdict === 'allow') {
    return { decision: 'allow', reason: `auto: the guardian cleared this call (${verdict.reason})` };
  }
  return { decision: 'ask', advice: verdict?.advice ?? null };
}

/** The guardian's judgement of one prompt, within the time limit; null when there is none — never throws. */
async function askGuardian(args: SettlePermissionPromptArgs, passed?: PolicyPass): Promise<SafetyVerdict | null> {
  if (!args.classifier) return null;
  const input = (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>;
  const command = args.toolName === 'Bash' && typeof input.command === 'string' ? input.command : '';
  // The limit — or the turn stopping — ends the guardian call too (its dispatch is aborted), not only this wait.
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onTurnAbort: (() => void) | undefined;
  const timeout = new Promise<null>((resolve) => {
    const stop = () => {
      // Tagged (B-2): the guardian call stops because its advice is no longer awaited.
      abort.abort(
        args.signal?.aborted ? args.signal.reason : new Error('permission advice: time limit reached (no advice)'),
      );
      resolve(null);
    };
    timer = setTimeout(stop, args.timeoutMs ?? ADVICE_TIMEOUT_MS);
    if (args.signal?.aborted) stop();
    else if (args.signal) {
      onTurnAbort = stop;
      args.signal.addEventListener('abort', stop, { once: true });
    }
  });
  try {
    const verdict = args.classifier
      .classify({
        signal: abort.signal,
        toolName: args.toolName,
        command,
        toolInput: input,
        matchedRuleIds: args.matchedRuleIds ?? [],
        cwd: passed?.cwd ?? args.cwd,
        ...(passed?.sandboxed === undefined ? {} : { sandboxed: passed.sandboxed }),
        user: args.user,
        model: args.model,
      })
      .then((v) => {
        if (v.safeguardFlag) {
          try {
            args.onSafeguardFlag?.(v.safeguardFlag);
          } catch {
            // The halt port logs its own failure; the prompt still gets no advice.
          }
          return null;
        }
        return v;
      })
      .catch(() => null);
    return await Promise.race([verdict, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onTurnAbort) args.signal?.removeEventListener('abort', onTurnAbort);
  }
}
