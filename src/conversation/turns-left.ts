/** What is left of a conversation after its rollbacks: the same for the page that shows it and for who checks a page. */

import { keepsFinalReply } from '../session/context-rollback';
import type { ConversationSession } from '../types';
import { getConversation, turnsOfSpan } from './recorder';
import type { ConversationTurn } from './types';

/**
 * The turns a rollback took out: those marked as such, those of a rollback whose marks were not saved, and those of one
 * that was asked for and runs with the next turn.
 */
export function turnsOut(
  turns: readonly ConversationTurn[],
  live: Pick<ConversationSession, 'pendingRewind' | 'contextRewinds'> | undefined,
): Set<ConversationTurn> {
  const out = new Set(turns.filter((turn) => turn.rewoundAt !== undefined));
  const asked = live?.pendingRewind;
  const spans: { from: number; to: number; label?: string }[] = [...(live?.contextRewinds ?? [])];
  if (typeof asked?.keptUntil === 'number') {
    spans.push({ from: asked.keptUntil, to: Number(asked.requestedAt), label: asked.label });
  }
  for (const { from, to, label } of spans) {
    for (const turn of turnsOfSpan(turns, { from, to, keepsFinalReply: keepsFinalReply(label) })) out.add(turn);
  }
  return out;
}

/** Whether `turnId` is the last thing that was said in the task, the bot's own summary of it aside. */
export async function isLastSaid(session: ConversationSession, turnId: string): Promise<boolean> {
  const turns = (session.conversationId ? await getConversation(session.conversationId) : null)?.turns ?? [];
  const out = turnsOut(turns, session);
  return turns.filter((turn) => !turn.executiveSummary && !out.has(turn)).pop()?.id === turnId;
}
