/**
 * `guardNoticeLine` — what a content guard puts in the error it throws. The
 * guards match a notice anywhere in the turn text, and only the first line of
 * that error is kept as the error the turn ended on, so the excerpt must be
 * the line that carries the notice — not whatever the text started with.
 */

import { textIndicatesRetryableRateLimit, textIndicatesUsageLimit } from '@soma/common/rate-limit';
import { describe, expect, it } from 'vitest';
import { guardNoticeLine } from '../stream-executor';

const NARRATION = 'Let me read the config first.';
const POOL_NOTICE =
  'API Error: Request rejected (429) · All 6 eligible accounts are rate-limited right now; retry in 600s.';

describe('guardNoticeLine', () => {
  it('returns the line the predicate matches, not the narration before it', () => {
    expect(guardNoticeLine(`${NARRATION}\n${POOL_NOTICE}`, textIndicatesRetryableRateLimit, 200)).toBe(POOL_NOTICE);
  });

  it('returns the FIRST matching line when several match', () => {
    const second = 'Request rejected (429) · All 2 eligible accounts are rate-limited right now; retry in 5s';
    expect(guardNoticeLine(`${NARRATION}\n${POOL_NOTICE}\n${second}`, textIndicatesRetryableRateLimit, 200)).toBe(
      POOL_NOTICE,
    );
  });

  it('a single-line notice comes back unchanged', () => {
    expect(guardNoticeLine(POOL_NOTICE, textIndicatesRetryableRateLimit, 200)).toBe(POOL_NOTICE);
    expect(guardNoticeLine('Prompt is too long', (line) => line.includes('Prompt is too long'), 200)).toBe(
      'Prompt is too long',
    );
  });

  it('drops the blank lines and the line-end whitespace around the notice', () => {
    expect(guardNoticeLine(`\n\n${NARRATION}\r\n\r\n  ${POOL_NOTICE}\r\n`, textIndicatesRetryableRateLimit, 200)).toBe(
      POOL_NOTICE,
    );
  });

  describe('no single line matches (a notice split over lines)', () => {
    // The pool predicate needs the retry hint and a gateway phrase together: the whole text has both, no line does.
    const SPLIT = `${NARRATION}\nAPI Error: Request rejected (429) · All 6 eligible accounts are rate-limited right now;\nretry in 600s.`;

    it('the precondition holds: the text matches, none of its lines does', () => {
      expect(textIndicatesRetryableRateLimit(SPLIT)).toBe(true);
      expect(SPLIT.split('\n').some((line) => textIndicatesRetryableRateLimit(line))).toBe(false);
    });

    it('returns the text on one line when it fits', () => {
      expect(guardNoticeLine(SPLIT, textIndicatesRetryableRateLimit, 200)).toBe(`${NARRATION} ${POOL_NOTICE}`);
    });

    it('returns the END of the text when it does not fit — a leak is what the turn ended on', () => {
      const excerpt = guardNoticeLine(SPLIT, textIndicatesRetryableRateLimit, 60);
      expect(excerpt).toBe(POOL_NOTICE.slice(-60));
      expect(excerpt).toMatch(/retry in 600s\.$/);
    });
  });

  describe('a matching line longer than the cap', () => {
    it('keeps its start while the start still matches', () => {
      const line = `You’ve hit your limit · resets 9pm (Asia/Seoul) ${'x'.repeat(300)}`;
      expect(guardNoticeLine(line, textIndicatesUsageLimit, 200)).toBe(line.slice(0, 200));
    });

    it('keeps its end when the start no longer carries the notice (narration and notice on one line)', () => {
      const narration = 'I will read the deployment configuration and the three manifests it references. '.repeat(3);
      expect(narration.length).toBeGreaterThan(200);
      const excerpt = guardNoticeLine(`${narration}${POOL_NOTICE}`, textIndicatesRetryableRateLimit, 200);
      expect(excerpt).toHaveLength(200);
      expect(excerpt.endsWith(POOL_NOTICE)).toBe(true);
    });
  });

  it('cuts an end only after secrets are masked: a credential whose start falls off the cut is not kept', () => {
    const secret = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';
    const text = `Calling it with "api_key": "${secret}"\nthe request was rejected\nretry in 600s`;
    // Unmasked, the last 60 chars would begin inside the credential and keep its last 20 chars.
    const excerpt = guardNoticeLine(text, () => false, 60);
    expect(excerpt).not.toContain('ABCDEFGH');
    expect(excerpt).toContain('"[REDACTED]"');
    expect(excerpt).toMatch(/the request was rejected retry in 600s$/);
  });

  it('never cuts through a character', () => {
    expect(guardNoticeLine('\u{1F642}'.repeat(10), () => false, 3)).toBe('\u{1F642}'.repeat(3));
    expect(guardNoticeLine('\u{1F642}'.repeat(10), () => true, 3)).toBe('\u{1F642}'.repeat(3));
  });

  it('has nothing to return for an empty text', () => {
    expect(guardNoticeLine(undefined, () => true, 200)).toBe('');
    expect(guardNoticeLine(' \n ', () => true, 200)).toBe('');
  });
});
