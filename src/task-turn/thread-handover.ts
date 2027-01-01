/**
 * What an agent that gives work to other threads needs, whichever agent it is: an epic (#854) or a project's chat.
 * It sends a message into a thread and hears whether that was taken, reads how the thread's work ended and what it
 * answered last, and checks an instruction before it is sent.
 */

import type { RunReport } from '@soma/slack/followup-dispatcher';
import { NEW_TASK_LIMITS } from '../conversation/new-task';
import type { WorkLogEntry, WorkLogPage } from '../conversation/work-log';
import type { TurnOutcomeRecord } from '../types';

type Warn = { warn(msg: string, meta?: object): void };

/** A task's title: the given text's first non-empty line, cut at this many characters. */
const TASK_TITLE_MAX = 80;

/** A task's title from a text: its first non-empty line, cut at {@link TASK_TITLE_MAX}. */
export function taskTitleOf(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return (line ?? '').slice(0, TASK_TITLE_MAX);
}

/**
 * Why an instruction cannot be given, or undefined: the new-task bounds (not empty, at most
 * `NEW_TASK_LIMITS.maxPromptChars`) and plain text only — never a command (fable #700 R1).
 */
export function instructionProblem(instruction: string): { code: string; error: string } | undefined {
  const text = instruction.trim();
  if (text === '') return { code: 'empty-instruction', error: 'an instruction cannot be empty' };
  if (instruction.length > NEW_TASK_LIMITS.maxPromptChars) {
    return { code: 'too-long', error: `an instruction is at most ${NEW_TASK_LIMITS.maxPromptChars} characters` };
  }
  if (/^[/%!$]/.test(text)) {
    return { code: 'command', error: 'an instruction is plain text — it cannot start with / % ! or $' };
  }
  return undefined;
}

/**
 * A chain's end as whoever gave the work hears it, from the last run's outcome — or undefined when nothing ran
 * (a refused, blocked or denied message) or the work goes on by itself (an auto-compact stop).
 */
export function chainEndOf(
  outcome: RunReport['outcome'],
): { outcome: TurnOutcomeRecord['outcome']; reason?: string } | undefined {
  switch (outcome.result) {
    case 'safe':
      return { outcome: 'completed' };
    case 'blocked':
      if (outcome.reason === 'awaiting user choice') return { outcome: 'waiting' };
      // The one block that comes after its turn ran: the handoff ceiling stopped the work (review #872 fable P2-1).
      if (outcome.reason.startsWith('auto-handoff budget exhausted'))
        return { outcome: 'failed', reason: outcome.reason };
      return undefined;
    case 'error':
      return { outcome: 'failed', reason: outcome.reason };
    case 'interrupted':
      if (outcome.reason === 'auto-compact') return undefined;
      return outcome.reason === 'shutdown'
        ? { outcome: 'interrupted', reason: 'shutdown' }
        : { outcome: 'cancelled', ...(outcome.reason ? { reason: outcome.reason } : {}) };
    default:
      return undefined;
  }
}

export type ReadWorkLog = (
  conversationId: string,
  options: { beforeSeq?: number; limit?: number },
) => Promise<Pick<WorkLogPage, 'entries' | 'hasMore'>>;

/** A session's last answer: the main agent's last `final` in its work log (a few pages back at most). */
export async function readLatestFinal(
  readWorkLog: ReadWorkLog,
  conversationId: string,
): Promise<{ text: string; clipped: boolean } | undefined> {
  let beforeSeq: number | undefined;
  for (let page = 0; page < 5; page++) {
    const { entries, hasMore } = await readWorkLog(conversationId, {
      limit: 200,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    });
    for (let i = entries.length - 1; i >= 0; i--) {
      const e: WorkLogEntry = entries[i];
      if (e.kind === 'final' && !e.agentId) return { text: e.text, clipped: e.rawBytes !== undefined };
    }
    if (!hasMore || entries.length === 0) return undefined;
    beforeSeq = entries[0].seq;
  }
  return undefined;
}

/**
 * Wait for a best-effort post at most `ms` (#955 review, astra P2): Slack's client has no request
 * timeout and retries rate limits, so an unbounded wait on an optional reply would hold back the
 * work it precedes. Never throws; the post may still land after the wait ends.
 */
export function settleWithin(post: Promise<unknown>, ms: number): Promise<{ failed?: unknown; timedOut?: true }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    timer.unref?.();
    post.then(
      () => {
        clearTimeout(timer);
        resolve({});
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ failed: error });
      },
    );
  });
}

/** What a send into a thread became: taken (ran or queued), refused (settled without), or no answer in time. */
export type HandOver = 'taken' | 'refused' | 'timeout';

/**
 * Run `send` and wait for its receipt: `onAccepted` fires (taken), or `send` settles first (refused). `late`: told what
 * became of it after all, once, when there was no answer in time.
 */
export function handOver(
  send: (onAccepted: () => void) => Promise<unknown>,
  timeoutMs: number,
  logger: Warn,
  late?: (end: Exclude<HandOver, 'timeout'>) => void,
): Promise<HandOver> {
  return new Promise<HandOver>((resolve) => {
    let done: HandOver | undefined;
    const finish = (v: HandOver) => {
      const before = done;
      if (before && (before !== 'timeout' || v === 'timeout')) return;
      done = v;
      clearTimeout(timer);
      if (before) late?.(v as Exclude<HandOver, 'timeout'>);
      else resolve(v);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    timer.unref?.();
    send(() => finish('taken')).then(
      () => finish('refused'),
      (error) => {
        logger.warn('A message could not be sent into a thread', { error: (error as Error)?.message ?? String(error) });
        finish('refused');
      },
    );
  });
}
