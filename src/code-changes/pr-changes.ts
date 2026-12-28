/**
 * The session's own pull requests as change layers (.prd/26 §3, .prd/27 §4): a PR on the session's card that GitHub
 * says was created after the session started. Its files and patches come from GitHub; a merged PR is read from the
 * stored record instead (it does not change), and any other whose head and base did not move keeps its stored files.
 */

import { MAX_PR_FILES, PR_START_SLACK_MS, type PullAsk } from '@soma/remote-node/checkout-types';
import { closingIssueUrls } from '../issue-tree/relations';
import type { GitHubPullDetail, GitHubPullFile } from '../link-metadata-fetcher';
import { capPatch } from './git-diff-parse';
import { inOrder } from './in-order';
import type { StepOpen } from './progress';
import type { ChangedFile, ChangedFileStatus, PrChanges, PrState } from './types';

export { MAX_PR_FILES, PR_START_SLACK_MS, type PullAsk };
export const MAX_SESSION_PRS = 20;
/** PRs asked of GitHub at the same time: each is two or three calls one after another. */
const PRS_TOGETHER = 6;

export interface PrDeps {
  fetchPullDetail: (owner: string, repo: string, number: number) => Promise<GitHubPullDetail | undefined>;
  fetchPullFiles: (
    owner: string,
    repo: string,
    number: number,
    max: number,
  ) => Promise<{ files: GitHubPullFile[]; truncated: boolean; complete?: boolean } | undefined>;
  now: () => number;
  /** Reports what is being read (`progress.ts`). */
  step?: StepOpen;
}

const PULL_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/i;

export interface PullRef {
  owner: string;
  repo: string;
  number: number;
  /** `owner/name#number`, lower case. */
  id: string;
}

/**
 * A PR GitHub did not answer for, to be looked for in the session's checkouts (`mergedPulls`): its `repo` (lower case)
 * names the only checkouts asked.
 */

export function pullRefOf(url: string): PullRef | undefined {
  const m = PULL_URL.exec(url.trim());
  if (!m) return undefined;
  const number = Number(m[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return undefined;
  return { owner: m[1], repo: m[2], number, id: `${m[1]}/${m[2]}#${number}`.toLowerCase() };
}

function stateOf(d: GitHubPullDetail): PrState {
  if (d.merged || d.merged_at) return 'merged';
  if (d.state === 'closed') return 'closed';
  return d.draft ? 'draft' : 'open';
}

const FILE_STATUS: Record<string, ChangedFileStatus> = {
  added: 'added',
  removed: 'deleted',
  renamed: 'renamed',
  copied: 'added',
};

export function prFileOf(f: GitHubPullFile): ChangedFile {
  const file: ChangedFile = {
    path: f.filename,
    status: FILE_STATUS[f.status ?? ''] ?? 'modified',
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
  };
  if (f.previous_filename && f.previous_filename !== f.filename) file.oldPath = f.previous_filename;
  if (typeof f.patch === 'string' && f.patch) {
    const capped = capPatch(f.patch);
    file.patch = capped.patch;
    if (capped.truncated) file.patchTruncated = true;
  } else if ((f.changes ?? 0) > 0) {
    // GitHub leaves the patch out of a diff too large to show.
    file.patchTruncated = true;
  } else if (file.status !== 'renamed') {
    file.binary = true;
  }
  return file;
}

const time = (iso: string | null | undefined): number | undefined => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(t) ? t : undefined;
};

/**
 * The session's own PRs among `urls`, newest first. `prev` is the stored record: reused as is for a settled PR whose head
 * did not move, and kept when GitHub does not answer.
 */
export async function sessionPrChanges(
  urls: string[],
  startedAt: number | undefined,
  prev: PrChanges[],
  deps: PrDeps,
  /** Cuts the patches of each PR's freshly read files as they arrive; true when it dropped some. */
  trim?: (files: ChangedFile[]) => boolean,
  /** Filled with the PRs GitHub did not answer for and no stored record holds (or a local record to read again). */
  unread?: PullAsk[],
  /** Filled with the PRs not read whole this time: GitHub silent (the stored record stands), or their files not all there. */
  stale?: string[],
): Promise<PrChanges[]> {
  const refs = new Map<string, { ref: PullRef; url: string }>();
  for (const url of urls) {
    const ref = pullRefOf(url);
    if (ref && !refs.has(ref.id) && refs.size < MAX_SESSION_PRS) refs.set(ref.id, { ref, url });
  }
  const out: PrChanges[] = [];
  await inOrder(
    [...refs.values()],
    PRS_TOGETHER,
    ({ ref, url }) =>
      readPr(
        ref,
        url,
        startedAt,
        prev.find((p) => p.id === ref.id),
        deps,
      ),
    ({ pr, fresh, ask, silent }) => {
      // In the card's order, whichever came first: the budget cuts the same PRs as when they were read one by one.
      if (pr && fresh && trim?.(pr.files)) pr.patchesDropped = true;
      if (pr) out.push(pr);
      if (ask) unread?.push(ask);
      else if (pr && (silent || pr.filesStale)) stale?.push(`#${pr.number}`);
    },
  );
  return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** `fresh`: its files were listed now. `ask`: what to ask the checkouts for. `silent`: GitHub did not answer for it. */
interface PrAnswer {
  pr?: PrChanges;
  fresh?: boolean;
  ask?: PullAsk;
  silent?: true;
}

/** One PR of the card. */
async function readPr(
  ref: PullRef,
  url: string,
  startedAt: number | undefined,
  old: PrChanges | undefined,
  deps: PrDeps,
): Promise<PrAnswer> {
  // A merged PR does not change — unless its files never arrived whole, or the budget dropped their patches. A closed
  // one is asked again: it can be reopened, and merged later. A merged record from before .prd/29 (no `closes`) is
  // read once more for its closing refs; its files are reused below (same head and base), not listed again (G4).
  // A merged PR read from a session checkout (GitHub did not answer) is settled the same way; it has no closing refs.
  const settled = old && old.state === 'merged' && !old.filesStale && !old.patchesDropped;
  if (settled && (old.closes !== undefined || old.source === 'local')) return { pr: old };
  const done = deps.step?.('pr', `#${ref.number}`);
  try {
    const answer = await askPr(ref, url, startedAt, old, deps);
    done?.({
      ...(answer.pr ? { files: answer.pr.files.length } : {}),
      ...(answer.silent || answer.pr?.filesStale ? { failed: true } : {}),
    });
    return answer;
  } catch (error) {
    done?.({ failed: true });
    throw error;
  }
}

async function askPr(
  ref: PullRef,
  url: string,
  startedAt: number | undefined,
  old: PrChanges | undefined,
  deps: PrDeps,
): Promise<PrAnswer> {
  const readAt = deps.now();
  const detail = await deps.fetchPullDetail(ref.owner, ref.repo, ref.number);
  if (!detail) {
    // Nothing to show for it (a private repository the host's token cannot read): the collector asks the session's
    // checkouts. A record read there before whose files did not arrive whole is asked again.
    const ask = !old || old.source === 'local';
    return {
      silent: true,
      ...(old ? { pr: old } : {}),
      ...(ask ? { ask: { id: ref.id, url, repo: `${ref.owner}/${ref.repo}`.toLowerCase(), number: ref.number } } : {}),
    };
  }
  const createdAt = time(detail.created_at);
  // Not this session's: a PR it only looked at (created before it started).
  if (startedAt !== undefined && createdAt !== undefined && createdAt < startedAt - PR_START_SLACK_MS) return {};
  // The stored files are this head's against this base only when they arrived whole and kept their patches; a failed
  // or partial read, or one the budget cut, is asked again.
  const reusable =
    !!old &&
    !old.filesStale &&
    !old.patchesDropped &&
    !!old.headSha &&
    old.headSha === detail.head_sha &&
    old.baseSha === detail.base_sha;
  let files = reusable ? old.files : undefined;
  let filesTruncated = files ? old?.filesTruncated : undefined;
  let filesStale = false;
  let fresh = false;
  if (!files) {
    const listed = await deps.fetchPullFiles(ref.owner, ref.repo, ref.number, MAX_PR_FILES);
    if (listed) {
      files = listed.files.map(prFileOf);
      fresh = true;
      filesTruncated = listed.truncated || undefined;
      filesStale = listed.complete === false;
      // The files are of whatever head GitHub had when they were listed: a push between the two reads would store
      // one revision's counts with another's patches. Asked again next time unless the head and base held.
      const after = await deps.fetchPullDetail(ref.owner, ref.repo, ref.number);
      if (!after || after.head_sha !== detail.head_sha || after.base_sha !== detail.base_sha) filesStale = true;
    } else {
      files = old?.files ?? [];
      filesTruncated = old?.filesTruncated;
      filesStale = true;
    }
  }
  const pr: PrChanges = {
    id: ref.id,
    url: detail.html_url || url,
    repo: `${ref.owner}/${ref.repo}`.toLowerCase(),
    number: ref.number,
    state: stateOf(detail),
    additions: detail.additions ?? files.reduce((n, f) => n + f.additions, 0),
    deletions: detail.deletions ?? files.reduce((n, f) => n + f.deletions, 0),
    changedFiles: detail.changed_files ?? files.length,
    files,
    fetchedAt: deps.now(),
  };
  if (detail.title) pr.title = detail.title;
  if (detail.head_ref) pr.headRef = detail.head_ref;
  if (detail.head_sha) pr.headSha = detail.head_sha;
  if (detail.base_sha) pr.baseSha = detail.base_sha;
  if (detail.base_ref) pr.baseRef = detail.base_ref;
  // Always set on a fresh read (an empty list too): a stored record without it predates .prd/29 and says nothing.
  pr.closes = closingIssueUrls(detail.body, ref.owner, ref.repo);
  pr.relReadAt = readAt;
  const headRepo = detail.head_repo?.toLowerCase();
  if (headRepo && headRepo !== pr.repo) pr.headRepo = headRepo;
  if (createdAt !== undefined) pr.createdAt = createdAt;
  const mergedAt = time(detail.merged_at);
  if (mergedAt !== undefined) pr.mergedAt = mergedAt;
  if (filesTruncated) pr.filesTruncated = true;
  if (filesStale) pr.filesStale = true;
  return { pr, fresh };
}
