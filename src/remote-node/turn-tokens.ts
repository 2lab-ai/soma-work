/**
 * Turn tokens (#1531, .prd/42 §6, R7): the key a node turn's CLI presents to its node's loopback proxy, and the main
 * side checks on every `api` request and `rpc` call of that turn. One per spawn, bound to (node, session, turn), kept
 * here only as a SHA-256, in memory — a main restart ends every turn, so no token outlives one. It dies the moment its
 * turn ends, its connection is lost, or its node is deleted (`revokeTurn` · `revokeNode`).
 *
 * A turn token opens only the LLM proxy and the git credentials of its own turn. It is not the channel token (RN-2b),
 * which admits the data connection once and never travels again (C2: neither replaces the other).
 */
import { createHash, randomBytes } from 'node:crypto';

export const TURN_TOKEN_PREFIX = 'swtt_';

/** Which turn a token belongs to. */
export interface TurnBinding {
  readonly nodeId: string;
  readonly sessionKey: string;
  readonly turnId: string;
}

export type TurnTokenCheck = { readonly ok: true } | { readonly ok: false; readonly reason: 'unknown' | 'other-turn' };

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameTurn(a: TurnBinding, b: TurnBinding): boolean {
  return a.nodeId === b.nodeId && a.sessionKey === b.sessionKey && a.turnId === b.turnId;
}

export class TurnTokens {
  /** hash → the turn it opens. Only live tokens are here. */
  private readonly live = new Map<string, TurnBinding>();

  /** A new token for `binding` (one turn may hold one at a time; a second issue replaces the first). */
  issue(binding: TurnBinding): string {
    this.revokeTurn(binding);
    const token = `${TURN_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    this.live.set(hashOf(token), { nodeId: binding.nodeId, sessionKey: binding.sessionKey, turnId: binding.turnId });
    return token;
  }

  /** Whether `token` is live and opens exactly `binding`. */
  check(token: unknown, binding: TurnBinding): TurnTokenCheck {
    if (typeof token !== 'string' || !token.startsWith(TURN_TOKEN_PREFIX)) return { ok: false, reason: 'unknown' };
    const owner = this.live.get(hashOf(token));
    if (!owner) return { ok: false, reason: 'unknown' };
    return sameTurn(owner, binding) ? { ok: true } : { ok: false, reason: 'other-turn' };
  }

  /** Whether the turn holds a live token (it is running and its token was not revoked). */
  isLive(binding: TurnBinding): boolean {
    for (const owner of this.live.values()) if (sameTurn(owner, binding)) return true;
    return false;
  }

  /** The turn ended (or its connection was lost): its token is dead now. True when there was one. */
  revokeTurn(binding: TurnBinding): boolean {
    let found = false;
    for (const [hash, owner] of this.live) {
      if (sameTurn(owner, binding)) {
        this.live.delete(hash);
        found = true;
      }
    }
    return found;
  }

  /** The node was deleted: every token of it is dead now. How many there were. */
  revokeNode(nodeId: string): number {
    let count = 0;
    for (const [hash, owner] of this.live) {
      if (owner.nodeId === nodeId) {
        this.live.delete(hash);
        count += 1;
      }
    }
    return count;
  }
}
