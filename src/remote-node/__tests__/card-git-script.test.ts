/**
 * `withoutXcrunCacheNoise` — the real-CLI git tests drop only the xcrun cache lines macOS's `/usr/bin/git` shim prints
 * when CLI 2.1.354's sandbox refuses its cache in the per-user temp folder; every other "Operation not permitted" stays.
 */
import { describe, expect, it } from 'vitest';
import { withoutXcrunCacheNoise } from '../__fixtures__/card-git-script';

const XCRUN_LINE =
  "git: error: couldn't create cache file '/var/folders/td/abc123/T/xcrun_db-u0Lygcb1' (errno=Operation not permitted)";
const LOCK_LINE = 'error: could not lock config file /card/m1/.git/config: Operation not permitted';

describe('withoutXcrunCacheNoise', () => {
  it('drops only the xcrun cache lines and keeps the rest in order', () => {
    const text = [XCRUN_LINE, XCRUN_LINE, 'warning: You appear to have cloned an empty repository.', 'pushed=abc'].join(
      '\n',
    );
    expect(withoutXcrunCacheNoise(text)).toBe(
      ['warning: You appear to have cloned an empty repository.', 'pushed=abc'].join('\n'),
    );
  });

  it('keeps a real git denial, so the tests still catch it', () => {
    const text = [XCRUN_LINE, LOCK_LINE].join('\n');
    const kept = withoutXcrunCacheNoise(text);
    expect(kept).toBe(LOCK_LINE);
    expect(kept).toMatch(/Operation not permitted|could not lock config|cannot copy/);
  });

  it('keeps a cache-file line for anything but an xcrun_db file, or with another errno', () => {
    const other =
      "git: error: couldn't create cache file '/var/folders/td/abc123/T/other-cache' (errno=Operation not permitted)";
    const otherErrno =
      "git: error: couldn't create cache file '/var/folders/td/abc123/T/xcrun_db-u0Lygcb1' (errno=No space left on device)";
    const prefixed = `before ${XCRUN_LINE}`;
    for (const line of [other, otherErrno, prefixed]) expect(withoutXcrunCacheNoise(line)).toBe(line);
  });

  it('passes undefined through', () => {
    expect(withoutXcrunCacheNoise(undefined)).toBeUndefined();
  });
});
