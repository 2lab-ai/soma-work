/**
 * A work session's code changes (.prd/26, .prd/27 §3): what the session did to code, in four layers that do not overlap.
 *
 *   uncommitted  the working tree and index against HEAD, new untracked files included
 *   committed    commits in HEAD that no pull request of the session has yet
 *   pr           the files of the session's open (or draft) pull requests
 *   merged       the files of the session's merged pull requests
 *
 * One document per conversation holds the patches (CodeChangesStore); the session keeps only the summary
 * (`ConversationSession.codeChanges`), which the model reads and the board stamps.
 */

import type {
  CodeChangeLayer,
  CodeChangePrState,
  CodeChangesSummary,
  CodeChangeTotals,
} from 'somalib/model-commands/session-types';

/** The summary type lives with the session snapshot the model reads (somalib); these are its names here. */
export type ChangeLayer = CodeChangeLayer;
export type PrState = CodeChangePrState;
export type LayerTotals = CodeChangeTotals;
export type { CodeChangesSummary };

export const CHANGE_LAYERS: readonly ChangeLayer[] = ['uncommitted', 'committed', 'pr', 'merged'];

// The checkout's shapes are the shared reader's (RN-7 #1538 — the node runs it too): `packages/remote-node/src/checkout-types.ts`.
export type {
  ChangedFile,
  ChangedFileStatus,
  CheckoutChanges,
  CommitRef,
  LayerFiles,
  PrChanges,
} from '@soma/remote-node/checkout-types';

import type { CheckoutChanges, PrChanges } from '@soma/remote-node/checkout-types';

/** A PR on the session's card that neither GitHub nor a session checkout could read: listed, so the tab can say why. */
export interface UnreadPr {
  url: string;
  /** `owner/name`, lower case. */
  repo: string;
  number: number;
}

export interface CodeChangesDoc {
  version: 1;
  conversationId: string;
  owner: { id: string; name: string };
  sessionStartedAt?: number;
  updatedAt: number;
  checkouts: CheckoutChanges[];
  /** The session's own pull requests (created after it started), newest first. */
  prs: PrChanges[];
  /** The card's PRs that could not be read at all (absent when there are none). */
  unreadPrs?: UnreadPr[];
  /**
   * What the metrics already took for this conversation — commit shas and merged PR ids — marked once the result was
   * handed on (`CodeChangesStore.markCounted`); until then each collect hands them on again.
   */
  counted: { commits: string[]; merges?: string[] };
}
