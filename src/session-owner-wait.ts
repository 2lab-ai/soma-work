import { goalBoardPlace } from '@soma/slack/goal/board';
import type { ConversationSession } from './types';

/** A goal read with no host memory: no turn held, nobody driving, no restart resume pending. */
const NO_GOAL_RUNTIME = { turnHeld: false, driven: false, resumePending: false };

/**
 * Z 2026-12-01 (응답 대기 아카이브) — the session waits on its owner by what it holds itself: its state says so, a
 * question stays on its panel (a restart that put it to sleep resets the state but keeps the question), its plan waits
 * to start, or its goal asks (cap · stall) or the loop stopped it. One rule for a sleeping card (the dashboard adds the
 * host's in-memory asks on top) and for the archive its sleep's expiry writes (`awaitingOwner`), so a question left
 * open keeps its place in 응답 대기 아카이브 when the card is archived.
 */
export function waitsOnOwner(
  s: Pick<ConversationSession, 'activityState' | 'actionPanel' | 'taskPlan' | 'goal'>,
): boolean {
  const state = s.activityState || 'idle';
  if (state === 'waiting') return true;
  if (s.actionPanel?.pendingQuestion) return true;
  if (s.taskPlan?.state === 'awaiting' && state === 'idle') return true;
  return goalBoardPlace(s, NO_GOAL_RUNTIME)?.col === 'waiting';
}
