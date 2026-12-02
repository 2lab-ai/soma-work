/**
 * Turn tokens (#1531, .prd/42 §6, R7): the key a node turn's CLI presents to the LLM proxy and the git helper. Bound to
 * (node, session, turn), kept only as a hash, dead the moment the turn ends, its node is deleted or the main side
 * stops serving it.
 */
import { describe, expect, it } from 'vitest';
import { TURN_TOKEN_PREFIX, TurnTokens } from '../turn-tokens';

const A = { nodeId: 'node_a', sessionKey: 'work:C1:1.1', turnId: 'turn-1' };

describe('TurnTokens', () => {
  it('issues a fresh, unguessable token per turn', () => {
    const tokens = new TurnTokens();
    const one = tokens.issue(A);
    const two = tokens.issue({ ...A, turnId: 'turn-2' });
    expect(one.startsWith(TURN_TOKEN_PREFIX)).toBe(true);
    expect(one).toMatch(/^swtt_[A-Za-z0-9_-]{43}$/);
    expect(one).not.toBe(two);
  });

  it('opens only the (node, session, turn) it was issued for', () => {
    const tokens = new TurnTokens();
    const token = tokens.issue(A);
    expect(tokens.check(token, A)).toEqual({ ok: true });
    expect(tokens.check(token, { ...A, turnId: 'turn-2' })).toEqual({ ok: false, reason: 'other-turn' });
    expect(tokens.check(token, { ...A, sessionKey: 'work:C1:2.2' })).toEqual({ ok: false, reason: 'other-turn' });
    expect(tokens.check(token, { ...A, nodeId: 'node_b' })).toEqual({ ok: false, reason: 'other-turn' });
    expect(tokens.check('swtt_not-a-token-that-was-issued', A)).toEqual({ ok: false, reason: 'unknown' });
    expect(tokens.check(undefined, A)).toEqual({ ok: false, reason: 'unknown' });
  });

  it('a turn’s end kills its token at once', () => {
    const tokens = new TurnTokens();
    const token = tokens.issue(A);
    expect(tokens.isLive(A)).toBe(true);
    expect(tokens.revokeTurn(A)).toBe(true);
    expect(tokens.check(token, A)).toEqual({ ok: false, reason: 'unknown' });
    expect(tokens.isLive(A)).toBe(false);
    expect(tokens.revokeTurn(A)).toBe(false);
  });

  it('a node’s deletion kills every token of that node, and only those', () => {
    const tokens = new TurnTokens();
    const a1 = tokens.issue(A);
    const a2 = tokens.issue({ ...A, turnId: 'turn-2' });
    const b = { nodeId: 'node_b', sessionKey: 'work:C2:1.1', turnId: 'turn-9' };
    const b1 = tokens.issue(b);
    expect(tokens.revokeNode('node_a')).toBe(2);
    expect(tokens.check(a1, A).ok).toBe(false);
    expect(tokens.check(a2, { ...A, turnId: 'turn-2' }).ok).toBe(false);
    expect(tokens.check(b1, b)).toEqual({ ok: true });
  });

  it('keeps no token value, only its hash', () => {
    const tokens = new TurnTokens();
    const token = tokens.issue(A);
    expect(JSON.stringify([...(tokens as unknown as { live: Map<string, unknown> }).live])).not.toContain(token);
  });
});
