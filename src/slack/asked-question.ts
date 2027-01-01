import type { ConversationSession } from '../types';

/**
 * The question a session asks now, by the turn and the moment it was asked; undefined when none is. The same words asked
 * again are another question: an answer that waited for somebody's word belongs to the one it was given to.
 */
export function askedQuestionOf(session: ConversationSession | undefined): string | undefined {
  const { pendingChoice, questionTurnId, pendingQuestion } = session?.actionPanel ?? {};
  // The turn's number outlives its question.
  const turnId = pendingChoice?.turnId ?? (pendingQuestion ? questionTurnId : undefined);
  return turnId ? `${turnId}:${pendingChoice?.createdAt ?? ''}` : undefined;
}

type WithPanel = Pick<ConversationSession, 'actionPanel'>;
type OpenQuestions = <Q extends { id: string }>(session: WithPanel, questions: Q[]) => Q[];
let openQuestions: OpenQuestions | undefined;

/** The choice handler knows which parts of a form that Slack shows in parts are answered. */
export function setOpenQuestions(fn: OpenQuestions | undefined): void {
  openQuestions = fn;
}

/** The questions of a form that nobody has answered yet; all of them while nobody can tell. */
export function openQuestionsOf<Q extends { id: string }>(session: WithPanel, questions: Q[]): Q[] {
  return openQuestions?.(session, questions) ?? questions;
}
