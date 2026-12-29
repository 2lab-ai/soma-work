import type { ConversationSession } from './types';

type RetryState = Pick<ConversationSession, 'sessionId' | 'pendingRetrySessionId' | 'refusedRequest'>;

/** Whether the session's retry brings words the model never got (`refusedRequest`): its card waits for its node. */
export function hasWaitingWords(session: Pick<RetryState, 'refusedRequest'> | undefined): boolean {
  return (session?.refusedRequest?.words?.length ?? 0) > 0;
}

/**
 * Whether the session's pending auto-retry is still its own: it belongs to the current run, or it brings waiting words —
 * those are the card's, and stay when an error drops the CLI session.
 */
export function ownsPendingRetry(session: RetryState): boolean {
  if (hasWaitingWords(session)) return true;
  return session.pendingRetrySessionId !== undefined && session.pendingRetrySessionId === session.sessionId;
}
