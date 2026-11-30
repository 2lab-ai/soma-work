/**
 * How a node proves who it is (#1528, ADR 0004 §2, .prd/42 §6): its own Ed25519 key. The node makes the pair when it
 * registers and sends only the public half; the main host keeps that and nothing else. Every control connection
 * starts with a fresh nonce from the main side, and the node answers with a signature over `nodeId|nonce|ts`.
 *
 * `verifyNodeAuth` is the main side's check — RN-2b calls it as is. It refuses, in this order:
 *   wrong-node     the frame names another node than the one being checked
 *   wrong-nonce    the frame answers another connection's challenge (a replay)
 *   stale          the node's clock is more than {@link AUTH_MAX_CLOCK_SKEW_MS} away from the main side's
 *   bad-key        the registered public key cannot be read as an Ed25519 key
 *   bad-signature  the signature does not verify for `nodeId|nonce|ts` under that key (another key, an edited field)
 *
 * Keys travel as base64 DER: the public key as SPKI, the private key as PKCS#8.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import type { AuthFrame } from './control-frames';

/** How far apart the node's and the main side's clocks may be (ms), either way. */
export const AUTH_MAX_CLOCK_SKEW_MS = 60_000;

export interface NodeKeyPair {
  /** Base64 DER (SPKI) — what the main side keeps. */
  readonly publicKey: string;
  /** Base64 DER (PKCS#8) — never leaves the node. */
  readonly privateKey: string;
}

export function generateNodeKeyPair(): NodeKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  };
}

function publicKeyObject(publicKey: string): KeyObject | undefined {
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(publicKey)) return undefined;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `publicKey` is a node public key (base64 DER SPKI, Ed25519) — the main side's registration check. */
export function isNodePublicKey(publicKey: unknown): boolean {
  return typeof publicKey === 'string' && publicKeyObject(publicKey) !== undefined;
}

/** A fresh challenge: 32 random bytes, base64url. */
export function newChallengeNonce(): string {
  return randomBytes(32).toString('base64url');
}

/** What the node signs. The separator cannot occur in a node id or a nonce (their formats exclude it). */
export function authMessage(nodeId: string, nonce: string, ts: number): string {
  return `${nodeId}|${nonce}|${ts}`;
}

/** The node's answer to `nonce`, signed with its private key. */
export function createNodeAuthFrame(options: {
  readonly privateKey: string;
  readonly nodeId: string;
  readonly nonce: string;
  readonly now?: number;
}): AuthFrame {
  const ts = options.now ?? Date.now();
  const key = createPrivateKey({ key: Buffer.from(options.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const sig = sign(null, Buffer.from(authMessage(options.nodeId, options.nonce, ts)), key).toString('base64');
  return { type: 'auth', nodeId: options.nodeId, nonce: options.nonce, ts, sig };
}

export type NodeAuthVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'wrong-node' | 'wrong-nonce' | 'stale' | 'bad-key' | 'bad-signature' };

/** The main side's check of a node's `auth` frame against the node it expects and the nonce it sent. */
export function verifyNodeAuth(
  frame: AuthFrame,
  expected: {
    readonly nodeId: string;
    readonly nonce: string;
    readonly publicKey: string;
    readonly now?: number;
    readonly maxSkewMs?: number;
  },
): NodeAuthVerdict {
  if (frame.nodeId !== expected.nodeId) return { ok: false, reason: 'wrong-node' };
  if (frame.nonce !== expected.nonce) return { ok: false, reason: 'wrong-nonce' };
  const now = expected.now ?? Date.now();
  if (!Number.isSafeInteger(frame.ts) || Math.abs(now - frame.ts) > (expected.maxSkewMs ?? AUTH_MAX_CLOCK_SKEW_MS)) {
    return { ok: false, reason: 'stale' };
  }
  const key = publicKeyObject(expected.publicKey);
  if (!key) return { ok: false, reason: 'bad-key' };
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(authMessage(frame.nodeId, frame.nonce, frame.ts)),
      key,
      Buffer.from(frame.sig, 'base64'),
    );
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, reason: 'bad-signature' };
}
