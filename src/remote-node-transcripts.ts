/**
 * RN-8 (#1539) — where the main host reads a card's conversation (its CLI transcript): the cost and usage readers and
 * the restart redelivery ask here. Not remote code: a slot the daemon fills with the node cards' mirror at boot, with
 * both remote-node switches on (`src/remote-node/conversation-mirror.ts`, loaded only then), and the one rule:
 *
 * - a main card (no `nodePlacement`): this host's own CLI folder, as always;
 * - a node card: its node's mirror on this host, only when proven complete (the node sealed the last turn that wrote
 *   it, and the bytes here are the sealed ones) and holding the card's latest point (its context anchor — so a copy
 *   that turns run without a mirror left behind is not read); otherwise nothing is read here, with the reason.
 *
 * Without the mirror (a switch off) nothing changes: every card is read in this host's folder, as before RN-8 (a node
 * card's conversation is not there — nothing of it is found).
 */
import { decodeContextAnchor } from '@soma/slack/context-anchor';

/** The node cards' mirror, as the readers see it (`ConversationMirror.proven`). */
export interface NodeCardMirror {
  /** Whether `nodeId`'s copy of session `sessionId` is proven complete (and holds the entry `holds`, when named). */
  proven(
    nodeId: string,
    sessionId: string,
    holds?: string,
  ): { readonly complete: true; readonly configDir: string } | { readonly complete: false; readonly reason: string };
  /** Heard after a node turn's seal (or its lack) judged a session: the readers read a proven one then. */
  onSettled(listener: (nodeId: string, sessionId: string, complete: boolean) => void): void;
}

let mirror: NodeCardMirror | undefined;

/** The daemon installs the mirror at boot (both switches on); undefined removes it (tests). */
export function setNodeCardMirror(next: NodeCardMirror | undefined): void {
  mirror = next;
}

/** Where a card's conversation is read: this host's CLI folder, a node's proven mirror (a CLI config folder), or not. */
export type TranscriptSource =
  | { readonly kind: 'main' }
  | { readonly kind: 'mirror'; readonly configDir: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

interface CardLike {
  readonly nodePlacement?: unknown;
  readonly sessionId?: string;
  readonly contextAnchor?: string;
}

/** Where to read the conversation `sessionId` (default: the card's current one) of `card`. */
export function transcriptSourceOf(card: CardLike | undefined, sessionId = card?.sessionId): TranscriptSource {
  const placement = card?.nodePlacement as { readonly nodeId?: unknown } | null | undefined;
  // A main card — or any card while the mirror is not installed (a switch off): this host's folder, as before RN-8.
  if (placement === undefined || placement === null || !mirror) return { kind: 'main' };
  if (typeof placement.nodeId !== 'string' || !sessionId) {
    return { kind: 'unavailable', reason: 'the card has no conversation on its node yet' };
  }
  const anchor = decodeContextAnchor(card?.contextAnchor);
  const holds = anchor && anchor.sid === sessionId ? anchor.uuid : undefined;
  const proof = mirror.proven(placement.nodeId, sessionId, holds);
  return proof.complete
    ? { kind: 'mirror', configDir: proof.configDir }
    : { kind: 'unavailable', reason: proof.reason };
}

/**
 * The card's transcript text through `read` (`readTranscriptText`: a session id and, for a node card, the mirror's
 * config folder), or undefined when it is not read here.
 */
export function readCardTranscript(
  card: CardLike | undefined,
  read: (sessionId: string, configDir?: string) => string | undefined,
): string | undefined {
  const sessionId = card?.sessionId;
  if (!sessionId) return undefined;
  const source = transcriptSourceOf(card, sessionId);
  if (source.kind === 'unavailable') return undefined;
  return source.kind === 'mirror' ? read(sessionId, source.configDir) : read(sessionId);
}
