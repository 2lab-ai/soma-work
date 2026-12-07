/**
 * RN-9 (#1540, D6-c) — a node card's placement may name the checkout its owner chose (`checkout {root, path}`): from
 * then on the checkout is the card's folder everywhere the card's folder is used on the main side — the policy's write
 * root and relative paths (`nodeCardFolder`) — while `workDir` stays the card's folder under the work root (its
 * uploads). A damaged checkout makes the whole placement damaged: the card does not start (never in the card folder
 * instead, never on the main host).
 */
import { describe, expect, it } from 'vitest';
import { assertNodePlacement, NodeTurnUnavailableError, nodeCardFolder } from '../node-placement';

const BASE = { nodeId: 'node_0123456789abcdef', workDir: '/Users/me/soma-work/s1', placedBy: 'U0OWNER01' };
const CHECKOUT = { root: '/Users/me/src', path: '/Users/me/src/soma-work' };

describe('RN-9 — a placement’s chosen checkout', () => {
  it('is kept as it is, and is the card’s folder from then on', () => {
    const placement = assertNodePlacement({ ...BASE, checkout: CHECKOUT });
    expect(placement.checkout).toEqual(CHECKOUT);
    expect(nodeCardFolder(placement)).toBe(CHECKOUT.path);
    // Without one: the card's folder under the work root (RN-4c).
    expect(nodeCardFolder(assertNodePlacement(BASE))).toBe(BASE.workDir);
  });

  it.each([
    ['a relative path', { root: '/Users/me/src', path: 'soma-work' }],
    ['a path outside its root', { root: '/Users/me/src', path: '/Users/me/other' }],
    ['a root of /', { root: '/', path: '/x' }],
    ['a `..` step', { root: '/Users/me/src', path: '/Users/me/src/../x' }],
    ['an extra field', { ...CHECKOUT, home: '/Users/me' }],
    ['not an object', '/Users/me/src/soma-work'],
    ['null', null],
  ])('a checkout that is %s makes the placement damaged: the card does not start', (_what, checkout) => {
    expect(() => assertNodePlacement({ ...BASE, checkout })).toThrow(NodeTurnUnavailableError);
  });
});
