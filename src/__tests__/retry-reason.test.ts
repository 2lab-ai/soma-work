import { describe, expect, it } from 'vitest';
import { RETRY_REASON_MAX_CHARS, retryReasonLine } from '../retry-reason';

describe('retryReasonLine — the error line a dashboard card shows next to a scheduled resume', () => {
  it('takes the first non-empty line of an Error, string or message-bearing object', () => {
    expect(retryReasonLine(new Error('\n  429 rate-limited  \nstack'))).toBe('429 rate-limited');
    expect(retryReasonLine('timed out\nmore')).toBe('timed out');
    expect(retryReasonLine({ message: 'overloaded (529)' })).toBe('overloaded (529)');
  });

  it('collapses whitespace and bounds the length with an ellipsis', () => {
    expect(retryReasonLine('a \t  b')).toBe('a b');
    const long = retryReasonLine('x'.repeat(RETRY_REASON_MAX_CHARS + 50)) ?? '';
    expect(long).toHaveLength(RETRY_REASON_MAX_CHARS);
    expect(long.endsWith('…')).toBe(true);
  });

  it('masks secrets over the whole message before it takes the line and cuts it — a cut cannot split one past the masking', () => {
    const secret = 'q1w2e3r4'.repeat(40);
    const quoted = retryReasonLine(new Error(`upstream rejected: {"api_key": "${secret}"}`)) ?? '';
    expect(quoted).toBe('upstream rejected: {"api_key": "[REDACTED]"}');
    // A key block carried on one line (an error body with escaped newlines), longer than the cut.
    const dashes = '-'.repeat(5);
    const escaped = `upstream sent ${dashes}BEGIN PRIVATE KEY${dashes}\\n${'KEYBYTES'.repeat(40)}\\n${dashes}END PRIVATE KEY${dashes} rejected`;
    const line = retryReasonLine(new Error(escaped)) ?? '';
    expect(line).toBe('upstream sent [REDACTED] rejected');
    expect(line).not.toContain('KEYBYTES');
  });

  it('no text → undefined (the card then shows no error line)', () => {
    expect(retryReasonLine(new Error(''))).toBeUndefined();
    expect(retryReasonLine(undefined)).toBeUndefined();
    expect(retryReasonLine(null)).toBeUndefined();
    expect(retryReasonLine('   \n  ')).toBeUndefined();
  });
});
