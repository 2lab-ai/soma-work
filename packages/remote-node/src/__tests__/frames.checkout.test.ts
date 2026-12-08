/**
 * RN-9 (#1540, D6) — a spawn frame may put the card's CLI in the existing checkout its owner chose: `cwd` is then that
 * checkout — an absolute node path (it lies outside the node's work root, so it cannot go relative to it) — inside the
 * allowed root it was chosen under (`checkout.root`), and the card's own folder, where its uploads land, is
 * `checkout.cardFolder` (relative to the work root, as RN-4c's `cwd`). Strict: anything else is refused.
 */
import { describe, expect, it } from 'vitest';
import { decodeFrame, FrameProtocolError, isNodeCheckout } from '../frames';

const ROOT = '/Users/me/src';
const REPO = '/Users/me/src/soma-work';
const spawn = (cwd: string, extra: Record<string, unknown>) =>
  JSON.stringify({ type: 'spawn', cwd, args: [], env: {}, cliVersion: '2.0.0', turnId: 't1', ...extra });
const PROFILE = { plugins: [], uploads: [] };

describe('RN-9 — a spawn frame puts the CLI in a chosen checkout', () => {
  it('cwd is the checkout (an absolute node path in its root), the card folder relative to the work root', () => {
    const checkout = { root: ROOT, cardFolder: 'session-1' };
    expect(decodeFrame(spawn(REPO, { checkout, profile: PROFILE }))).toMatchObject({
      type: 'spawn',
      cwd: REPO,
      checkout,
    });
    // The allowed root itself may be the checkout.
    expect(decodeFrame(spawn(ROOT, { checkout, profile: PROFILE }))).toMatchObject({ cwd: ROOT });
    // No checkout: as before (RN-4c).
    expect(decodeFrame(spawn('session-1', {}))).not.toHaveProperty('checkout');
  });

  it.each([
    ['a relative cwd', 'soma-work', { root: ROOT, cardFolder: 's1' }],
    ['a cwd outside the root', '/Users/me/other', { root: ROOT, cardFolder: 's1' }],
    ['a cwd that only shares the root’s prefix', '/Users/me/src2/x', { root: ROOT, cardFolder: 's1' }],
    ['a cwd climbing out', '/Users/me/src/../x', { root: ROOT, cardFolder: 's1' }],
    ['a `.` step', '/Users/me/src/./x', { root: ROOT, cardFolder: 's1' }],
    ['an empty step', '/Users/me/src//x', { root: ROOT, cardFolder: 's1' }],
    ['a trailing slash on the root', REPO, { root: `${ROOT}/`, cardFolder: 's1' }],
    ['the file system root as the root', '/x', { root: '/', cardFolder: 's1' }],
    ['a control character', `${ROOT}/x\ny`, { root: ROOT, cardFolder: 's1' }],
    ['a backslash', `${ROOT}/x\\y`, { root: ROOT, cardFolder: 's1' }],
    ['an absolute card folder', REPO, { root: ROOT, cardFolder: '/Users/me/soma-work/s1' }],
    ['a card folder climbing out', REPO, { root: ROOT, cardFolder: '../s1' }],
    ['no card folder', REPO, { root: ROOT }],
    ['an extra field', REPO, { root: ROOT, cardFolder: 's1', path: REPO }],
    ['not an object', REPO, ROOT],
    ['an overlong cwd', `/r/${'a'.repeat(4096)}`, { root: '/r', cardFolder: 's1' }],
  ])('refuses %s', (_what, cwd, checkout) => {
    expect(() => decodeFrame(spawn(cwd, { checkout, profile: PROFILE }))).toThrow(FrameProtocolError);
  });

  // Review R3 R1 — the profile carries what a checkout turn may not do (the git writes it denies, the program folders it
  // keeps off): a checkout without one is no frame. A card folder's spawn without one still is (a main side before RN-4c).
  it('review R3 R1: refuses a checkout with no profile; a card folder spawn without one still decodes', () => {
    expect(() => decodeFrame(spawn(REPO, { checkout: { root: ROOT, cardFolder: 's1' } }))).toThrow(
      /spawn\.checkout.*spawn\.profile/,
    );
    expect(decodeFrame(spawn('session-1', {}))).not.toHaveProperty('profile');
  });

  it('`isNodeCheckout` is the one rule both sides read', () => {
    expect(isNodeCheckout({ root: '/a/b', path: '/a/b/c/d' })).toBe(true);
    expect(isNodeCheckout({ root: '/a/b', path: '/a/b' })).toBe(true);
    expect(isNodeCheckout({ root: '/a/b', path: '/a/bc' })).toBe(false);
    expect(isNodeCheckout({ root: '/', path: '/a' })).toBe(false);
    expect(isNodeCheckout({ root: '/a/b', path: '/a/b/' })).toBe(false);
  });
});
