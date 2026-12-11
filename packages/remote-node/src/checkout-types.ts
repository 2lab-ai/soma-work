/**
 * The shapes of a checkout's code changes (.prd/26, .prd/27 §3) — what the checkout reader (`checkout-changes.ts`) gives,
 * on the main host for a main card and on a node for a node card (RN-7, #1538: the node runs the same reader on its own
 * disk and the main side decodes its answer strictly, `node-reads.ts`). Moved here from `src/code-changes/types.ts`
 * (rules/packaging.md — one body, both sides); the document and the summary stay on the main side.
 */

/** A pull request's state, as the card names it (the same union as `CodeChangePrState` in somalib's session types). */
export type PrState = 'open' | 'draft' | 'merged' | 'closed';

export type ChangedFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface ChangedFile {
  path: string;
  /** The path before a rename. */
  oldPath?: string;
  status: ChangedFileStatus;
  additions: number;
  deletions: number;
  binary?: true;
  /** Unified hunks from the first `@@` on; absent for a binary file, a file past the budget, or in a list answer. */
  patch?: string;
  /** The patch was cut at the per-file budget. */
  patchTruncated?: true;
  /** The executable bit changed: `100644 → 100755` (uncommitted layer). */
  modeChange?: string;
}

export interface LayerFiles {
  files: ChangedFile[];
  additions: number;
  deletions: number;
  /** More files changed than the layer keeps. */
  truncated?: true;
}

export interface CommitRef {
  sha: string;
  subject: string;
  /** Committer time, epoch ms. */
  at: number;
}

export interface CheckoutChanges {
  /** Stable id of the checkout within the document: a short hash of its directory. */
  id: string;
  /** `owner/name` (lower case) for a GitHub remote, else `local:<folder name>`. */
  repo: string;
  /** The checkout's directory relative to the session's own folder when under it, else its folder name. */
  dir: string;
  branch?: string;
  head?: string;
  /**
   * `skipped` says why a layer was not read this time (the repository's config runs commands, git failed, the git dir
   * changed during the read). A layer read before is kept as it was then, with the reason; else it is empty.
   */
  uncommitted: LayerFiles & {
    skipped?: string;
  };
  committed: LayerFiles & {
    /** The commit the layer is measured from. */
    base?: string;
    commits: CommitRef[];
    skipped?: string;
  };
}

export interface PrChanges {
  /** `owner/name#number` (lower-case repo). */
  id: string;
  url: string;
  repo: string;
  number: number;
  title?: string;
  state: PrState;
  additions: number;
  deletions: number;
  changedFiles: number;
  headRef?: string;
  headSha?: string;
  /** The head's repository (`owner/name`, lower case) when it is not `repo` — a fork's branch. */
  headRepo?: string;
  /** The base commit the files were read against: a moved base changes them, the head staying put. */
  baseSha?: string;
  /** .prd/29 — the base branch (a stacked PR: another session PR's head) and the issues its body closes (URLs). */
  baseRef?: string;
  /** Set by every read since .prd/29 (`[]` = closes nothing); absent on an older record, which tells nothing. */
  closes?: string[];
  /** When the read behind `closes`/`baseRef` began: a reused record replays them with this time, not a newer one. */
  relReadAt?: number;
  /** Epoch ms. */
  createdAt?: number;
  /** Epoch ms. */
  mergedAt?: number;
  files: ChangedFile[];
  filesTruncated?: true;
  /** The last files request failed (or stopped part-way): the next collect asks again, whatever the head. */
  filesStale?: true;
  /** Patches were dropped for the document's size budget: the next collect reads the files again. */
  patchesDropped?: true;
  /**
   * `local`: GitHub did not answer for this PR (a private repository the host's token cannot read), so it was read from
   * a session checkout of its repository — the commit on the default branch that merged it. Merged PRs only.
   */
  source?: 'local';
  fetchedAt: number;
}

/** A PR the collector asks a checkout for (GitHub did not answer for it). */
export type PullAsk = Pick<PrChanges, 'id' | 'url' | 'repo' | 'number'>;

/** The most files one PR keeps. */
export const MAX_PR_FILES = 300;
/** A PR created this long before the session's recorded start still counts (clock skew, a start stamped late). */
export const PR_START_SLACK_MS = 2 * 60_000;
