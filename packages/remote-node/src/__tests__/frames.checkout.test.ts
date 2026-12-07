/**
 * RN-9 (#1540, D6) — a spawn frame may name the existing checkout its CLI works in: `checkout {root, path}`, both
 * absolute node paths (the checkout lies outside the node's work root, so it cannot go relative to it), the path inside
 * the allowed root it was chosen under. The frame's `cwd` stays the card's folder relative to the work root (uploads
 * land there). Strict: anything but two canonical absolute paths, the path inside the root, is refused.
 */
import { describe, expect, it } from 'vitest';
import { decodeFrame, FrameProtocolError, isNodeCheckout } from '../frames';

const spawn = (extra: Record<string, unknown>) =>
  JSON.stringify({ type: 'spawn', cwd: 'session-1', args: [], env: {}, cliVersion: '2.0.0', turnId: 't1', ...extra });

describe('RN-9 — a spawn frame names the checkout its CLI works in', () => {
  it('carries `checkout {root, path}` as two absolute node paths, the path inside the root (or the root itself)', () => {
    const checkout = { root: '/Users/me/src', path: '/Users/me/src/soma-work' };
    expect(decodeFrame(spawn({ checkout }))).toMatchObject({ type: 'spawn', cwd: 'session-1', checkout });
    expect(decodeFrame(spawn({ checkout: { root: '/Users/me/src/r', path: '/Users/me/src/r' } }))).toMatchObject({
      checkout: { root: '/Users/me/src/r', path: '/Users/me/src/r' },
    });
    // No checkout: as before (RN-4c).
    expect(decodeFrame(spawn({}))).not.toHaveProperty('checkout');
  });

  it.each([
    ['a relative root', { root: 'src', path: '/Users/me/src/x' }],
    ['a relative path', { root: '/Users/me/src', path: 'x' }],
    ['a path outside the root', { root: '/Users/me/src', path: '/Users/me/other' }],
    ['a path that only shares the root’s prefix', { root: '/Users/me/src', path: '/Users/me/src2/x' }],
    ['a path climbing out', { root: '/Users/me/src', path: '/Users/me/src/../x' }],
    ['a `.` step', { root: '/Users/me/src', path: '/Users/me/src/./x' }],
    ['an empty step', { root: '/Users/me/src', path: '/Users/me/src//x' }],
    ['a trailing slash', { root: '/Users/me/src/', path: '/Users/me/src/x' }],
    ['the file system root as the root', { root: '/', path: '/x' }],
    ['a control character', { root: '/Users/me/src', path: '/Users/me/src/x\ny' }],
    ['a NUL', { root: '/Users/me/src', path: '/Users/me/src/x\u0000' }],
    ['a backslash', { root: '/Users/me/src', path: '/Users/me/src/x\\y' }],
    ['an extra field', { root: '/Users/me/src', path: '/Users/me/src/x', home: '/Users/me' }],
    ['a missing path', { root: '/Users/me/src' }],
    ['not an object', '/Users/me/src/x'],
    ['an overlong path', { root: '/r', path: `/r/${'a'.repeat(4096)}` }],
  ])('refuses %s', (_what, checkout) => {
    expect(() => decodeFrame(spawn({ checkout }))).toThrow(FrameProtocolError);
  });

  it('`isNodeCheckout` is the one rule both sides read', () => {
    expect(isNodeCheckout({ root: '/a/b', path: '/a/b/c/d' })).toBe(true);
    expect(isNodeCheckout({ root: '/a/b', path: '/a/b' })).toBe(true);
    expect(isNodeCheckout({ root: '/a/b', path: '/a/bc' })).toBe(false);
    expect(isNodeCheckout({ root: '/', path: '/a' })).toBe(false);
    expect(isNodeCheckout({ root: '/a/b', path: '/a/b/' })).toBe(false);
  });
});
