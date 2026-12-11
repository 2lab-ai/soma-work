/**
 * `guardNoticeLine` — what a content guard puts in the error it throws. The
 * guards match a notice anywhere in the turn text, and only the first line of
 * that error is kept as the error the turn ended on, so the excerpt must be
 * the line that carries the notice — not whatever the text started with.
 */

import { parseRetryAfterMs, textIndicatesRetryableRateLimit, textIndicatesUsageLimit } from '@soma/common/rate-limit';
import { describe, expect, it } from 'vitest';
import { guardNoticeLine, matchedNoticeLine } from '../stream-executor';

const NARRATION = 'Let me read the config first.';
const POOL_NOTICE =
  'API Error: Request rejected (429) · All 6 eligible accounts are rate-limited right now; retry in 600s.';
/**
 * Narration and the pool notice on ONE line, padded so that the line's 200th character is the first digit of the
 * retry time: its first 200 characters end "… retry in 6" — still a pool rejection to the predicate, and a 6 s wait
 * to whoever parses them.
 */
const ONE_LINE = `${'Reading the three service manifests the deployment configuration references'.padEnd(
  200 - POOL_NOTICE.indexOf('600s.') - 2,
  '.',
)} ${POOL_NOTICE}`;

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

  describe('a matching line longer than the cap keeps the end that still carries the notice, else the start', () => {
    it('narration and notice on one line: the excerpt ends with the notice', () => {
      const narration = 'I will read the deployment configuration and the three manifests it references. '.repeat(3);
      expect(narration.length).toBeGreaterThan(200);
      const excerpt = guardNoticeLine(`${narration}${POOL_NOTICE}`, textIndicatesRetryableRateLimit, 200);
      expect(excerpt).toHaveLength(200);
      expect(excerpt.endsWith(POOL_NOTICE)).toBe(true);
    });

    it('the cut never lands inside the retry time: the excerpt ends "retry in 600s.", not "retry in 6"', () => {
      // The precondition: one line, whose first 200 characters stop inside the number and still match.
      expect(ONE_LINE.includes('\n')).toBe(false);
      const start = ONE_LINE.slice(0, 200);
      expect(start.endsWith('retry in 6')).toBe(true);
      expect(textIndicatesRetryableRateLimit(start)).toBe(true);
      expect(parseRetryAfterMs(start)).toBe(6_000);

      const excerpt = guardNoticeLine(ONE_LINE, textIndicatesRetryableRateLimit, 200);
      expect(excerpt.endsWith('retry in 600s.')).toBe(true);
      expect(excerpt.endsWith('retry in 6')).toBe(false);
      expect(excerpt).toBe(ONE_LINE.slice(-200));
    });

    it('a notice at the start of the line: the end no longer matches, so the start is kept — with its reset time', () => {
      const line = `You’ve hit your limit · resets 9pm (Asia/Seoul) ${'x'.repeat(300)}`;
      expect(textIndicatesUsageLimit(line.slice(-200))).toBe(false);
      const excerpt = guardNoticeLine(line, textIndicatesUsageLimit, 200);
      expect(excerpt).toBe(line.slice(0, 200));
      expect(excerpt).toContain('resets 9pm');
    });

    it('neither end carries the whole notice: the end is kept', () => {
      // The gateway phrase and the retry hint are more than a cap apart, so no 60-char cut holds both.
      const line = `Request rejected (429) ${'x'.repeat(100)} retry in 600s.`;
      expect(textIndicatesRetryableRateLimit(line)).toBe(true);
      expect(textIndicatesRetryableRateLimit(line.slice(0, 60))).toBe(false);
      expect(textIndicatesRetryableRateLimit(line.slice(-60))).toBe(false);
      expect(guardNoticeLine(line, textIndicatesRetryableRateLimit, 60)).toBe(line.slice(-60));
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

describe('matchedNoticeLine', () => {
  it('returns the whole matching line, trimmed and never cut — what a caller parses a retry time from', () => {
    const line = matchedNoticeLine(`${NARRATION}\n  ${ONE_LINE}\r\n`, textIndicatesRetryableRateLimit);
    expect(line).toBe(ONE_LINE);
    expect(line?.length).toBeGreaterThan(200);
    expect(parseRetryAfterMs(line)).toBe(600_000);
  });

  it('is undefined when no single line matches', () => {
    expect(matchedNoticeLine(`${NARRATION}\nrequest rejected\nretry in 600s.`, textIndicatesRetryableRateLimit)).toBe(
      undefined,
    );
    expect(matchedNoticeLine(undefined, () => true)).toBe(undefined);
  });
});
