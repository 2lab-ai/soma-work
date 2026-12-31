import { describe, expect, it } from 'vitest';
import type { ConversationSession } from '../../types';
import { ANSWERED_SENDS_KEEP, addAnsweredSend, hasAnswered, readAnsweredSends } from '../answered-sends';

describe('the messages of a page that a command took whole', () => {
  it('are known by their number and their sender, once each, the newest kept', () => {
    const session = {} as ConversationSession;
    expect(addAnsweredSend(session, { ref: 'pj-1', by: 'U1' })).toBe(true);
    expect(addAnsweredSend(session, { ref: 'pj-1', by: 'U1' })).toBe(false);
    expect(hasAnswered(session, { ref: 'pj-1', by: 'U1' })).toBe(true);
    expect(hasAnswered(session, { ref: 'pj-1', by: 'U2' })).toBe(false);
    for (let n = 0; n < ANSWERED_SENDS_KEEP; n += 1) addAnsweredSend(session, { ref: `pj-a${n}`, by: 'U1' });
    expect(session.answeredSends).toHaveLength(ANSWERED_SENDS_KEEP);
    expect(hasAnswered(session, { ref: 'pj-1', by: 'U1' })).toBe(false);
  });

  it('are read back from a file, and nothing else in it is', () => {
    expect(readAnsweredSends([{ ref: 'pj-1', by: 'U1', more: 1 }, { ref: 2, by: 'U1' }, null])).toEqual([
      { ref: 'pj-1', by: 'U1' },
    ]);
    expect([readAnsweredSends('pj-1'), readAnsweredSends([null])]).toEqual([undefined, undefined]);
  });
});
