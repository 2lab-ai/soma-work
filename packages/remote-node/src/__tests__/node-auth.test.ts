/**
 * A node proves who it is with its own Ed25519 key (#1528, ADR 0004 §2): the main side keeps only the public key and
 * sends a fresh nonce on every connection; the node signs `nodeId|nonce|ts`. `verifyNodeAuth` is the main side's
 * check (RN-2b uses it as is), so its refusals are the contract: a signature from another key, a timestamp outside the
 * allowed clock skew, a different node, a nonce other than the one this connection was given.
 */
import { describe, expect, it } from 'vitest';
import {
  AUTH_MAX_CLOCK_SKEW_MS,
  authMessage,
  createNodeAuthFrame,
  generateNodeKeyPair,
  isNodePublicKey,
  newChallengeNonce,
  verifyNodeAuth,
} from '../node-auth';

const NOW = 1_796_000_000_000;

describe('node auth', () => {
  it('generates an Ed25519 key pair whose public half the main side can read back', () => {
    const keys = generateNodeKeyPair();
    expect(isNodePublicKey(keys.publicKey)).toBe(true);
    // The private key is never the public key, and two nodes never share one.
    expect(keys.privateKey).not.toBe(keys.publicKey);
    expect(generateNodeKeyPair().publicKey).not.toBe(keys.publicKey);
  });

  it('does not take just anything as a public key', () => {
    for (const bad of ['', 'not base64 !!', Buffer.from('x'.repeat(44)).toString('base64')]) {
      expect(isNodePublicKey(bad)).toBe(false);
    }
    // An RSA or a private key is not a node public key either.
    expect(isNodePublicKey(generateNodeKeyPair().privateKey)).toBe(false);
  });

  it('issues a fresh, URL-safe nonce every time', () => {
    const a = newChallengeNonce();
    const b = newChallengeNonce();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  });

  it('signs nodeId|nonce|ts', () => {
    expect(authMessage('node_1', 'nonce', 42)).toBe('node_1|nonce|42');
  });

  it('accepts what the node signed for this connection', () => {
    const keys = generateNodeKeyPair();
    const nonce = newChallengeNonce();
    const frame = createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: 'node_1', nonce, now: NOW });
    expect(frame).toMatchObject({ type: 'auth', nodeId: 'node_1', nonce, ts: NOW });
    expect(verifyNodeAuth(frame, { nodeId: 'node_1', nonce, publicKey: keys.publicKey, now: NOW })).toEqual({
      ok: true,
    });
  });

  it('allows a clock skew of up to the bound either way, and not one millisecond more', () => {
    const keys = generateNodeKeyPair();
    const nonce = newChallengeNonce();
    for (const skew of [AUTH_MAX_CLOCK_SKEW_MS, -AUTH_MAX_CLOCK_SKEW_MS]) {
      const frame = createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: 'n', nonce, now: NOW + skew });
      expect(verifyNodeAuth(frame, { nodeId: 'n', nonce, publicKey: keys.publicKey, now: NOW })).toEqual({ ok: true });
    }
    for (const skew of [AUTH_MAX_CLOCK_SKEW_MS + 1, -AUTH_MAX_CLOCK_SKEW_MS - 1]) {
      const frame = createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: 'n', nonce, now: NOW + skew });
      expect(verifyNodeAuth(frame, { nodeId: 'n', nonce, publicKey: keys.publicKey, now: NOW })).toEqual({
        ok: false,
        reason: 'stale',
      });
    }
    expect(AUTH_MAX_CLOCK_SKEW_MS).toBe(60_000);
  });

  it('refuses a signature made with another key', () => {
    const node = generateNodeKeyPair();
    const thief = generateNodeKeyPair();
    const nonce = newChallengeNonce();
    const frame = createNodeAuthFrame({ privateKey: thief.privateKey, nodeId: 'n', nonce, now: NOW });
    expect(verifyNodeAuth(frame, { nodeId: 'n', nonce, publicKey: node.publicKey, now: NOW })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('refuses a frame for another node, and a signature moved to another node id', () => {
    const a = generateNodeKeyPair();
    const b = generateNodeKeyPair();
    const nonce = newChallengeNonce();
    const signedByA = createNodeAuthFrame({ privateKey: a.privateKey, nodeId: 'node_a', nonce, now: NOW });
    // The connection is node B's: a frame naming node A is not one.
    expect(verifyNodeAuth(signedByA, { nodeId: 'node_b', nonce, publicKey: b.publicKey, now: NOW })).toEqual({
      ok: false,
      reason: 'wrong-node',
    });
    // A's signature relabelled as B's does not verify against B's key, nor against A's (it signed another id).
    const relabelled = { ...signedByA, nodeId: 'node_b' };
    expect(verifyNodeAuth(relabelled, { nodeId: 'node_b', nonce, publicKey: b.publicKey, now: NOW })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
    expect(verifyNodeAuth(relabelled, { nodeId: 'node_b', nonce, publicKey: a.publicKey, now: NOW })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('refuses a replay: a signature for an earlier connection does not answer this one', () => {
    const keys = generateNodeKeyPair();
    const earlier = newChallengeNonce();
    const frame = createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: 'n', nonce: earlier, now: NOW });
    const current = newChallengeNonce();
    expect(verifyNodeAuth(frame, { nodeId: 'n', nonce: current, publicKey: keys.publicKey, now: NOW })).toEqual({
      ok: false,
      reason: 'wrong-nonce',
    });
    // Rewriting the nonce to the current one breaks the signature.
    expect(
      verifyNodeAuth(
        { ...frame, nonce: current },
        { nodeId: 'n', nonce: current, publicKey: keys.publicKey, now: NOW },
      ),
    ).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('refuses a changed timestamp (the signature covers it)', () => {
    const keys = generateNodeKeyPair();
    const nonce = newChallengeNonce();
    const frame = createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: 'n', nonce, now: NOW - 10 * 60_000 });
    expect(verifyNodeAuth({ ...frame, ts: NOW }, { nodeId: 'n', nonce, publicKey: keys.publicKey, now: NOW })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('answers a registered key it cannot read with a refusal, not an exception', () => {
    const keys = generateNodeKeyPair();
    const nonce = newChallengeNonce();
    const frame = createNodeAuthFrame({ privateKey: keys.privateKey, nodeId: 'n', nonce, now: NOW });
    expect(verifyNodeAuth(frame, { nodeId: 'n', nonce, publicKey: 'garbage', now: NOW })).toEqual({
      ok: false,
      reason: 'bad-key',
    });
  });
});
