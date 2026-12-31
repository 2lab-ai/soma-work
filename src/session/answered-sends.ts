/** The messages of a page that a command took whole (`ConversationSession.answeredSends`). */

import type { AnsweredSend, ConversationSession } from '../types';

export const ANSWERED_SENDS_KEEP = 50;

/** The same session with one more; false when it has it already. */
export function addAnsweredSend(session: ConversationSession, send: AnsweredSend): boolean {
  if (hasAnswered(session, send)) return false;
  session.answeredSends = [...(session.answeredSends ?? []), send].slice(-ANSWERED_SENDS_KEEP);
  return true;
}

export const hasAnswered = (
  session: Pick<ConversationSession, 'answeredSends'> | undefined,
  { ref, by }: { ref: string; by?: string },
): boolean => !!session?.answeredSends?.some((each) => each.ref === ref && (by === undefined || each.by === by));

/** What a file says of them; anything else in it is left out. */
export function readAnsweredSends(value: unknown): AnsweredSend[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sends = value.flatMap((each) =>
    typeof each?.ref === 'string' && typeof each?.by === 'string' ? [{ ref: each.ref, by: each.by }] : [],
  );
  return sends.length ? sends.slice(-ANSWERED_SENDS_KEEP) : undefined;
}
