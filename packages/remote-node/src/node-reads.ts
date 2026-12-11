/**
 * RN-7 (#1538, .prd/42 §3 · §4, R9 · R21) — what the main side may read from a node about a node card's folder, and the
 * shape of each answer. Both sides hold this module: the main side encodes a query and decodes the node's answer, the
 * node (`packages/soma-agent/src/node-reads.ts`) decodes the query and answers it from its own disk.
 *
 * The reads travel on the control connection — the card has no turn alive when its 변경점 tab is opened — as `read
 * {id, query}`, the node's `read-piece {id, size, offset, data}` one piece at a time (`read-next {id, offset}` asks for
 * the next), or `read-failed {id, reason}` (`control-frames.ts`).
 *
 * A query names the card's folder relative to the node's work root (`folder`) and anything in it relative to that folder
 * — no absolute path, no `.`/`..` step, so no path of the main side ever crosses and none can step out by spelling. The
 * node still holds every read to the folder on its own disk (no link on the way, its real path under the root). The
 * node's answer is a fact about its own folder (R20: the main side cannot check it), decoded strictly: a field off its
 * shape, an unknown field, a value past its cap refuses the whole answer.
 *
 *   checkout-dirs {folder}                          → {dirs: [path | '.'], complete}  the folder's checkouts
 *   checkout-read {folder, dir, startedAt?, commits?, prHeads?, pulls?}
 *                                                   → {checkout: CheckoutRead | null} one checkout, read by the shared
 *                                                                                    reader (`checkout-changes.ts`)
 *   checkouts {folder}                              → {checkouts: [{dir, owner, name, branch, sha}], complete}  its work branches
 *                                                                                    on GitHub (the PR reconcile's question)
 *   contains {folder, dir, sha}                     → {contains}  whether a checkout's HEAD holds a commit
 *   file {folder, path, max}                        → the file's bytes (a regular file, at most `max`)
 *
 * RN-9 (#1540): any query may carry `checkout {root, path}` — the card works in that chosen checkout (an absolute node
 * path inside the allowed root `root`, `isNodeCheckout`), so the folder read is the checkout: `dir` and `path` are then
 * relative to it (`folder` still names the card's own folder). The node checks the checkout on its own disk as at a
 * spawn before it reads. Sent only to an agent from `NODE_CHECKOUT_AGENT_VERSION` on (an older one refuses the field).
 */
import type { CheckoutRead, LocalPull, PrHead, SessionCommit } from './checkout-changes';
import type { ChangedFile, CheckoutChanges, CommitRef, LayerFiles, PullAsk } from './checkout-types';
import { isNodeCheckout, isNodeRelativePath } from './frames';
import { MAX_NODE_FILE_BYTES, MAX_NODE_READ_QUERY_BYTES } from './node-read-limits';

export { NODE_READS_AGENT_VERSION } from './control-frames';
export {
  MAX_NODE_FILE_BYTES,
  MAX_NODE_READ_ANSWER_BYTES,
  MAX_NODE_READ_PIECE_BYTES,
  MAX_NODE_READ_QUERY_BYTES,
} from './node-read-limits';

export class NodeReadShapeError extends Error {
  constructor(detail: string) {
    super(`node read: ${detail}`);
    this.name = 'NodeReadShapeError';
  }
}

export const NODE_READ_KINDS = ['checkout-dirs', 'checkout-read', 'checkouts', 'contains', 'file'] as const;
export type NodeReadKind = (typeof NODE_READ_KINDS)[number];

/** The most counted commits a `checkout-read` names to skip (the newest ones — older are past the reflog read). */
export const MAX_SKIP_COMMITS = 1000;
const MAX_PR_HEADS = 20;
const MAX_PULLS = 20;
/** The most checkout folders one `checkout-dirs` answer lists. */
export const MAX_NODE_READ_DIRS = 64;
const MAX_CHECKOUTS = 64;

/** RN-9 — the chosen checkout a query reads instead of the card's folder (absolute node paths, `isNodeCheckout`). */
export interface NodeReadCheckout {
  readonly root: string;
  readonly path: string;
}

export type NodeReadQuery = (
  | { readonly kind: 'checkout-dirs'; readonly folder: string }
  | {
      readonly kind: 'checkout-read';
      readonly folder: string;
      /** The checkout relative to the folder, `.` for the folder itself. */
      readonly dir: string;
      readonly startedAt?: number;
      readonly commits?: { readonly since: number; readonly skip: readonly string[] };
      readonly prHeads?: readonly PrHead[];
      readonly pulls?: readonly PullAsk[];
    }
  | { readonly kind: 'checkouts'; readonly folder: string }
  | { readonly kind: 'contains'; readonly folder: string; readonly dir: string; readonly sha: string }
  | { readonly kind: 'file'; readonly folder: string; readonly path: string; readonly max: number }
) & {
  /** RN-9 — the card's chosen checkout: the folder read is it, `dir` and `path` relative to it. */
  readonly checkout?: NodeReadCheckout;
};

/** A work branch of the card's folder on a GitHub remote (`checkouts`), its folder relative to the card's. */
export interface NodeCheckout {
  readonly dir: string;
  readonly owner: string;
  readonly name: string;
  readonly branch: string;
  readonly sha: string;
}

export interface CheckoutDirsAnswer {
  readonly dirs: string[];
  readonly complete: boolean;
}

// ── the checks ──────────────────────────────────────────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const SHA = /^[0-9a-f]{40,64}$/;
const SHORT_SHA = /^[0-9a-f]{7,64}$/;
const NAME = /^[\w.-]{1,100}$/;

function fail(detail: string): never {
  throw new NodeReadShapeError(detail);
}

function object(value: unknown, where: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${where} must be an object`);
  return value as Obj;
}

/** `value` has only `allowed` keys and every one of `required`. */
function keys(value: Obj, where: string, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`unexpected field "${key}" in ${where}`);
  }
  for (const key of required) if (!(key in value)) fail(`${where}.${key} is missing`);
}

function text(value: unknown, where: string, max: number, min = 0): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    fail(`${where} must be a string of ${min} to ${max} characters`);
  }
  return value;
}

function matching(value: unknown, where: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`${where} is off its format`);
  return value;
}

function count(value: unknown, where: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    fail(`${where} must be a whole number from 0 to ${max}`);
  }
  return value;
}

function list(value: unknown, where: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`${where} must be a list of at most ${max}`);
  return value;
}

function flag(value: unknown, where: string): true {
  if (value !== true) fail(`${where} must be true when present`);
  return true;
}

function bool(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') fail(`${where} must be true or false`);
  return value;
}

/** A path relative to the folder (or `.`, the folder itself, where `dot` allows it). */
function relative(value: unknown, where: string, dot = false): string {
  if (typeof value !== 'string') fail(`${where} must be a path relative to the card folder`);
  if (dot && value === '.') return value;
  if (!isNodeRelativePath(value)) fail(`${where} must be a path relative to the card folder`);
  return value;
}

/** Copies the optional keys of `from` that are present, each through its check. */
function optional<T extends object>(
  from: Obj,
  into: T,
  checks: Readonly<Record<string, (v: unknown, w: string) => unknown>>,
  where: string,
): T {
  for (const [key, check] of Object.entries(checks)) {
    if (key in from) (into as unknown as Obj)[key] = check(from[key], `${where}.${key}`);
  }
  return into;
}

function parseJson(bytes: Buffer | string, where: string): unknown {
  try {
    return JSON.parse(typeof bytes === 'string' ? bytes : bytes.toString('utf8'));
  } catch {
    fail(`${where} is not JSON`);
  }
}

// ── queries ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function prHead(value: unknown, where: string): PrHead {
  const v = object(value, where);
  keys(v, where, [], ['repo', 'headRepo', 'headSha']);
  return optional(
    v,
    {} as PrHead,
    {
      repo: (x, w) => text(x, w, 200, 1),
      headRepo: (x, w) => text(x, w, 200, 1),
      headSha: (x, w) => matching(x, w, SHA),
    },
    where,
  );
}

function pullAsk(value: unknown, where: string): PullAsk {
  const v = object(value, where);
  keys(v, where, ['id', 'url', 'repo', 'number']);
  const number = count(v.number, `${where}.number`);
  if (number === 0) fail(`${where}.number must be a PR number`);
  return {
    id: text(v.id, `${where}.id`, 300, 1),
    url: text(v.url, `${where}.url`, 500, 1),
    repo: text(v.repo, `${where}.repo`, 200, 1),
    number,
  };
}

/** RN-9 — a query's `checkout`: exactly `{root, path}`, a checkout inside its allowed root. */
function readCheckout(value: unknown): NodeReadCheckout {
  const v = object(value, 'query.checkout');
  keys(v, 'query.checkout', ['root', 'path']);
  if (!isNodeCheckout({ root: v.root, path: v.path })) {
    fail('query.checkout must be a canonical absolute node path inside its allowed root (not /)');
  }
  return { root: v.root as string, path: v.path as string };
}

function checkQuery(value: unknown): NodeReadQuery {
  const v = object(value, 'query');
  const checked = checkQueryOf(v);
  return 'checkout' in v ? { ...checked, checkout: readCheckout(v.checkout) } : checked;
}

function checkQueryOf(v: Obj): NodeReadQuery {
  const kind = v.kind;
  if (typeof kind !== 'string' || !(NODE_READ_KINDS as readonly string[]).includes(kind)) {
    fail(`unknown read ${JSON.stringify(kind)}`);
  }
  const folder = () => relative(v.folder, 'query.folder');
  switch (kind as NodeReadKind) {
    case 'checkout-dirs':
    case 'checkouts':
      keys(v, kind, ['kind', 'folder'], ['checkout']);
      return { kind: kind as 'checkouts', folder: folder() };
    case 'contains':
      keys(v, kind, ['kind', 'folder', 'dir', 'sha'], ['checkout']);
      return {
        kind: 'contains',
        folder: folder(),
        dir: relative(v.dir, 'query.dir', true),
        sha: matching(v.sha, 'query.sha', SHORT_SHA),
      };
    case 'file':
      keys(v, kind, ['kind', 'folder', 'path', 'max'], ['checkout']);
      return {
        kind: 'file',
        folder: folder(),
        path: relative(v.path, 'query.path'),
        max: count(v.max, 'query.max', MAX_NODE_FILE_BYTES),
      };
    case 'checkout-read': {
      keys(v, kind, ['kind', 'folder', 'dir'], ['startedAt', 'commits', 'prHeads', 'pulls', 'checkout']);
      const query = { kind: 'checkout-read', folder: folder(), dir: relative(v.dir, 'query.dir', true) } as Obj;
      if ('startedAt' in v) query.startedAt = count(v.startedAt, 'query.startedAt');
      if ('commits' in v) {
        const c = object(v.commits, 'query.commits');
        keys(c, 'query.commits', ['since', 'skip']);
        query.commits = {
          since: count(c.since, 'query.commits.since'),
          skip: list(c.skip, 'query.commits.skip', MAX_SKIP_COMMITS).map((s, i) =>
            matching(s, `query.commits.skip[${i}]`, SHA),
          ),
        };
      }
      if ('prHeads' in v) {
        query.prHeads = list(v.prHeads, 'query.prHeads', MAX_PR_HEADS).map((h, i) => prHead(h, `query.prHeads[${i}]`));
      }
      if ('pulls' in v)
        query.pulls = list(v.pulls, 'query.pulls', MAX_PULLS).map((p, i) => pullAsk(p, `query.pulls[${i}]`));
      return query as NodeReadQuery;
    }
  }
}

/** The query as the `read` frame carries it; throws {@link NodeReadShapeError} for one off its shape. */
export function encodeNodeReadQuery(query: NodeReadQuery): string {
  const checked = checkQuery(query);
  const text = JSON.stringify(checked);
  if (text.length > MAX_NODE_READ_QUERY_BYTES) fail(`the query is longer than ${MAX_NODE_READ_QUERY_BYTES} characters`);
  return text;
}

/** The query a `read` frame carries; throws {@link NodeReadShapeError} for one off its shape. */
export function decodeNodeReadQuery(text: string): NodeReadQuery {
  if (typeof text !== 'string' || text.length > MAX_NODE_READ_QUERY_BYTES) fail('the query is too long');
  return checkQuery(parseJson(text, 'the query'));
}

// ── answers ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const MAX_PATH = 4096;
const MAX_PATCH_TEXT = 1024 * 1024;
const MAX_FILES = 1000;
const STATUSES = new Set(['added', 'modified', 'deleted', 'renamed']);
const PR_STATES = new Set(['open', 'draft', 'merged', 'closed']);

function changedFile(value: unknown, where: string): ChangedFile {
  const v = object(value, where);
  keys(
    v,
    where,
    ['path', 'status', 'additions', 'deletions'],
    ['oldPath', 'binary', 'patch', 'patchTruncated', 'modeChange'],
  );
  if (typeof v.status !== 'string' || !STATUSES.has(v.status)) fail(`${where}.status is not a file status`);
  return optional(
    v,
    {
      path: text(v.path, `${where}.path`, MAX_PATH, 1),
      status: v.status as ChangedFile['status'],
      additions: count(v.additions, `${where}.additions`),
      deletions: count(v.deletions, `${where}.deletions`),
    } as ChangedFile,
    {
      oldPath: (x, w) => text(x, w, MAX_PATH, 1),
      binary: flag,
      patch: (x, w) => text(x, w, MAX_PATCH_TEXT),
      patchTruncated: flag,
      modeChange: (x, w) => text(x, w, 64, 1),
    },
    where,
  );
}

function files(value: unknown, where: string, max = MAX_FILES): ChangedFile[] {
  return list(value, where, max).map((f, i) => changedFile(f, `${where}[${i}]`));
}

function commitRef(value: unknown, where: string): CommitRef {
  const v = object(value, where);
  keys(v, where, ['sha', 'subject', 'at']);
  return {
    sha: matching(v.sha, `${where}.sha`, SHA),
    subject: text(v.subject, `${where}.subject`, 2000),
    at: count(v.at, `${where}.at`),
  };
}

function layerFiles(v: Obj, where: string): LayerFiles {
  const out: LayerFiles = {
    files: files(v.files, `${where}.files`),
    additions: count(v.additions, `${where}.additions`),
    deletions: count(v.deletions, `${where}.deletions`),
  };
  if ('truncated' in v) out.truncated = flag(v.truncated, `${where}.truncated`);
  return out;
}

function sessionCommit(value: unknown, where: string): SessionCommit {
  const v = object(value, where);
  keys(v, where, ['sha', 'at', 'additions', 'deletions']);
  return {
    sha: matching(v.sha, `${where}.sha`, SHA),
    at: count(v.at, `${where}.at`),
    additions: count(v.additions, `${where}.additions`),
    deletions: count(v.deletions, `${where}.deletions`),
  };
}

const PULL_REQUIRED = ['id', 'url', 'repo', 'number', 'state', 'additions', 'deletions', 'changedFiles', 'files'];
const PULL_OPTIONAL = [
  'title',
  'headRef',
  'headSha',
  'headRepo',
  'baseSha',
  'baseRef',
  'closes',
  'relReadAt',
  'createdAt',
  'mergedAt',
  'filesTruncated',
  'filesStale',
  'patchesDropped',
  'source',
  'failedPatches',
];

function localPull(value: unknown, where: string): LocalPull {
  const v = object(value, where);
  keys(v, where, PULL_REQUIRED, PULL_OPTIONAL);
  if (typeof v.state !== 'string' || !PR_STATES.has(v.state)) fail(`${where}.state is not a PR state`);
  const base = { ...pullAsk({ id: v.id, url: v.url, repo: v.repo, number: v.number }, where) };
  return optional(
    v,
    {
      ...base,
      state: v.state as LocalPull['state'],
      additions: count(v.additions, `${where}.additions`),
      deletions: count(v.deletions, `${where}.deletions`),
      changedFiles: count(v.changedFiles, `${where}.changedFiles`),
      files: files(v.files, `${where}.files`),
    } as LocalPull,
    {
      title: (x, w) => text(x, w, 1000),
      headRef: (x, w) => text(x, w, 1000, 1),
      headSha: (x, w) => matching(x, w, SHA),
      headRepo: (x, w) => text(x, w, 200, 1),
      baseSha: (x, w) => matching(x, w, SHA),
      baseRef: (x, w) => text(x, w, 1000, 1),
      closes: (x, w) => list(x, w, 100).map((u, i) => text(u, `${w}[${i}]`, 500, 1)),
      relReadAt: (x, w) => count(x, w),
      createdAt: (x, w) => count(x, w),
      mergedAt: (x, w) => count(x, w),
      filesTruncated: flag,
      filesStale: flag,
      patchesDropped: flag,
      source: (x, w) => (x === 'local' ? 'local' : fail(`${w} must be "local"`)),
      failedPatches: (x, w) => list(x, w, MAX_FILES).map((p, i) => text(p, `${w}[${i}]`, MAX_PATH, 1)),
    },
    where,
  );
}

function checkoutRead(value: unknown): CheckoutRead {
  const where = 'checkout';
  const v = object(value, where);
  keys(v, where, ['id', 'repo', 'dir', 'uncommitted', 'committed'], ['branch', 'head', 'sessionCommits', 'pulls']);
  const u = object(v.uncommitted, `${where}.uncommitted`);
  keys(u, `${where}.uncommitted`, ['files', 'additions', 'deletions'], ['truncated', 'skipped']);
  const k = object(v.committed, `${where}.committed`);
  keys(k, `${where}.committed`, ['files', 'additions', 'deletions', 'commits'], ['truncated', 'base', 'skipped']);
  const uncommitted: CheckoutChanges['uncommitted'] = layerFiles(u, `${where}.uncommitted`);
  if ('skipped' in u) uncommitted.skipped = text(u.skipped, `${where}.uncommitted.skipped`, 100, 1);
  const committed: CheckoutChanges['committed'] = {
    ...layerFiles(k, `${where}.committed`),
    commits: list(k.commits, `${where}.committed.commits`, 1000).map((c, i) =>
      commitRef(c, `${where}.committed.commits[${i}]`),
    ),
  };
  if ('base' in k) committed.base = matching(k.base, `${where}.committed.base`, SHA);
  if ('skipped' in k) committed.skipped = text(k.skipped, `${where}.committed.skipped`, 100, 1);
  const out: CheckoutRead = {
    id: matching(v.id, `${where}.id`, /^[0-9a-f]{1,64}$/),
    repo: text(v.repo, `${where}.repo`, 300, 1),
    dir: text(v.dir, `${where}.dir`, MAX_PATH, 1),
    uncommitted,
    committed,
  };
  if ('branch' in v) out.branch = text(v.branch, `${where}.branch`, 1000, 1);
  if ('head' in v) out.head = matching(v.head, `${where}.head`, SHA);
  if ('sessionCommits' in v) {
    out.sessionCommits = list(v.sessionCommits, `${where}.sessionCommits`, 300).map((c, i) =>
      sessionCommit(c, `${where}.sessionCommits[${i}]`),
    );
  }
  if ('pulls' in v)
    out.pulls = list(v.pulls, `${where}.pulls`, MAX_PULLS).map((p, i) => localPull(p, `${where}.pulls[${i}]`));
  return out;
}

/** `checkout-read`: the checkout as the node read it, or null when the folder holds none there. */
export function decodeCheckoutReadAnswer(bytes: Buffer): CheckoutRead | null {
  const v = object(parseJson(bytes, 'the answer'), 'the answer');
  keys(v, 'the answer', ['checkout']);
  return v.checkout === null ? null : checkoutRead(v.checkout);
}

/** `checkout-dirs`: the folder's checkouts, relative to it (`.` for the folder itself). */
export function decodeCheckoutDirsAnswer(bytes: Buffer): CheckoutDirsAnswer {
  const v = object(parseJson(bytes, 'the answer'), 'the answer');
  keys(v, 'the answer', ['dirs', 'complete']);
  return {
    dirs: list(v.dirs, 'the answer.dirs', MAX_NODE_READ_DIRS).map((d, i) => relative(d, `the answer.dirs[${i}]`, true)),
    complete: bool(v.complete, 'the answer.complete'),
  };
}

/**
 * `checkouts`: the folder's work branches on GitHub, each folder relative to the card's, and whether the node's scan read
 * every folder (`complete` — review R2 of #1611, G1: an incomplete answer does not rule a branch out).
 */
export function decodeCheckoutsAnswer(bytes: Buffer): { checkouts: NodeCheckout[]; complete: boolean } {
  const v = object(parseJson(bytes, 'the answer'), 'the answer');
  keys(v, 'the answer', ['checkouts', 'complete']);
  const complete = bool(v.complete, 'the answer.complete');
  const checkouts = list(v.checkouts, 'the answer.checkouts', MAX_CHECKOUTS).map((c, i) => {
    const where = `the answer.checkouts[${i}]`;
    const o = object(c, where);
    keys(o, where, ['dir', 'owner', 'name', 'branch', 'sha']);
    return {
      dir: relative(o.dir, `${where}.dir`, true),
      owner: matching(o.owner, `${where}.owner`, NAME),
      name: matching(o.name, `${where}.name`, NAME),
      branch: text(o.branch, `${where}.branch`, 1000, 1),
      sha: matching(o.sha, `${where}.sha`, SHA),
    };
  });
  return { checkouts, complete };
}

/** `contains`: whether the checkout's HEAD holds the commit. */
export function decodeContainsAnswer(bytes: Buffer): boolean {
  const v = object(parseJson(bytes, 'the answer'), 'the answer');
  keys(v, 'the answer', ['contains']);
  return bool(v.contains, 'the answer.contains');
}
