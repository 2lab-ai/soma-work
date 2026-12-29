import { describe, expect, it } from 'vitest';
import { deriveAutoResume } from '../conversation/dashboard';
import { ownsPendingRetry } from '../pending-retry';
import { holderErrorOf } from '../work-queue/host';

describe('a retry that brings waiting words is the card’s own, whatever became of its CLI session', () => {
  const NOW = 1_000;
  const base = {
    pendingRetryAt: NOW + 60_000,
    pendingRetryDetail: { reason: 'offline' },
    lastTurnError: { text: 'offline' },
  };
  const words = { user: 'U1', words: [{ text: 'go on' }] };

  it.each([
    ['of the current run', { sessionId: 's1', pendingRetrySessionId: 's1' }, true],
    ['of a previous run', { sessionId: 's2', pendingRetrySessionId: 's1' }, false],
    ['of no run', {}, false],
    ['with words, after an error dropped the run', { refusedRequest: words }, true],
    ['with words, in a run that began since', { sessionId: 's2', refusedRequest: words }, true],
    ['with nothing to bring', { refusedRequest: { user: 'U1', words: [] } }, false],
  ])('%s', (_, session, own) => {
    expect(ownsPendingRetry(session)).toBe(own);
    expect(deriveAutoResume({ ...base, ...session }, NOW) !== undefined).toBe(own);
    expect(holderErrorOf({ ...base, ...session }, NOW)?.retryAt !== undefined).toBe(own);
  });
});
