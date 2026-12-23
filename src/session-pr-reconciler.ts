/**
 * Turn-end reconciliation from GitHub (#833, epic #831): the PRs GitHub says the session's own branches have go on its
 * task card, however they were made — REST, the web UI, another machine. The one layer that does not depend on how a
 * command was spelled (L1, `githubEffectsOf`, reads the calls; this asks GitHub).
 *
 * For each git checkout under the session's directories: its current branch → `GET /repos/{o}/{r}/pulls?head=…`.
 *   - a PR created after the session started becomes the current link ('always'), unless the card already has it;
 *   - the current link only for this checkout's own PR: created after the session started, its head commit in the
 *     checkout, and the branch checked out by no other session (asked at decision time, so it holds across restarts);
 *     of several, the newest open one;
 *   - every other PR goes to history only ('history');
 *   - the PR's closing issues (`Closes #12`) go to history.
 * Budget: at most one query per branch per reconcile; a found answer is reused while the head sha is the same; an empty
 * answer is asked again next time (a PR can be opened without a new commit). One reconcile per session at a time, and a
 * minimum interval between them. Never throws.
 *
 * A node card (RN-7, #1538): its checkouts are on its node — its work branches and head commits are asked of the node
 * (`nodeCheckouts`), then GitHub as for any card, the same rules. Without node reads (a remote-node switch off) or with
 * its node offline, its PRs are not looked for: this host's folders are never read for it (a node path can name a
 * folder here too).
 */

import {
  type Checkout,
  containsCommitWith,
  githubRemoteOf,
  listCheckoutDirsWith,
  MAX_CHECKOUTS,
  scanGitCheckoutsWith,
} from '@soma/remote-node/checkout-dirs';
import { canonicalLinkUrl, classifyLinkUrl } from '@soma/slack/session-link-capture';
import { execFile } from 'child_process';
import path from 'path';
import { closingIssueUrls, type IssueTreeNote } from './issue-tree/relations';
import { isParkedRemoval } from './path-utils';
import type { SessionLink } from './types';

export type { Checkout };
export { githubRemoteOf };

export interface PullSummary {
  html_url: string;
  number: number;
  title?: string;
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
  created_at?: string;
  body?: string | null;
  head_sha?: string;
}

/** RN-7 — a node card's checkouts, read on its node (`src/remote-node/node-reads.ts`). */
export interface NodeCheckouts {
  findCheckouts(): Promise<Checkout[]>;
  containsCommit(dir: string, sha: string): Promise<boolean>;
  /** The node the card is on: its cards are asked one at a time (review R2 of #1611, G1). */
  readonly nodeId?: string;
  /** Whether the node is online now: an offline one is not asked. */
  online?(): boolean;
  /** The work branches with whether the node's scan read every folder; absent: `findCheckouts`, taken as complete. */
  workBranches?(): Promise<{ checkouts: Checkout[]; complete: boolean }>;
}

export interface ReconcilerDeps {
  findCheckouts: (dirs: string[]) => Promise<Checkout[]>;
  /** The PRs whose head is `owner:branch`; undefined when the query failed (nothing is cached then). */
  fetchPulls: (owner: string, name: string, branch: string) => Promise<PullSummary[] | undefined>;
  /** Whether the checkout's HEAD contains the commit (the PR's head is this checkout's work). */
  containsCommit: (dir: string, sha: string) => Promise<boolean>;
  /** Whether another, not terminated session has a checkout on `owner/name#branch` (the branch is then ambiguous). */
  checkedOutElsewhere: (sessionKey: string, owner: string, name: string, branch: string) => Promise<boolean>;
  noteLinks: (sessionKey: string, links: SessionLink[], mode: 'always' | 'history') => boolean;
  /** .prd/29 — what the PRs say about the session's issue tree (the issues each closes). */
  noteTree?: (sessionKey: string, entries: IssueTreeNote[]) => boolean;
  pushCard: (sessionKey: string) => void;
  /**
   * Whether `sessionKey` still names this session, not terminated — asked before every write. A reconcile can end after
   * the user closed the session and started another in the same thread: its PRs must not land on the new card.
   */
  isCurrent: (sessionKey: string, session: object) => boolean;
  now?: () => number;
  /** Minimum time between two reconciles of one session (a turn's continuations end several times). */
  minIntervalMs?: number;
  logger?: { debug: (msg: string, meta?: Record<string, unknown>) => void };
  /**
   * RN-7 — a node card's checkouts through its node (installed with both remote-node switches on); undefined (or a
   * throw) for a card it may not read. Absent or undefined: a node card's PRs are not looked for.
   */
  nodeCheckouts?: (session: object) => NodeCheckouts | undefined;
}

interface SessionLike {
  startedAt?: unknown;
  sessionWorkingDir?: unknown;
  workingDirectory?: unknown;
  sourceWorkingDirs?: unknown;
  links?: { pr?: { url?: unknown } } | null;
  linkHistory?: { prs?: Array<{ url?: unknown } | null> } | null;
  nodePlacement?: unknown;
}

export interface ReconcileArgs {
  sessionKey: string;
  session: SessionLike | Record<string, unknown> | null | undefined;
  workingDirectory: string;
}

export type SessionPrReconciler = ((args: ReconcileArgs) => void) & {
  /** Resolves when every reconcile in flight has finished (tests, shutdown). */
  idle: () => Promise<void>;
  /**
   * Resolves when the session has no reconcile running or waiting (one deferred by the interval included), or after
   * `maxWaitMs` — what reads the session's PR links after a turn (the code-changes collector) waits for it.
   */
  settled: (sessionKey: string, maxWaitMs?: number) => Promise<void>;
};

/** What is last known of a node card's checkouts: its stored change document's (`owner/name` lower case, branch). */
export interface KnownCheckout {
  readonly repo: string;
  readonly branch?: string;
}

export interface ElsewhereDeps {
  /** The sessions besides `sessionKey`'s, not terminated. */
  others: (sessionKey: string) => Iterable<SessionLike | Record<string, unknown>>;
  /** This host's checkout scan (`scanGitCheckouts`), stopping at the first match. */
  scan: (
    dirs: string[],
    max: number,
    stop: (c: Checkout) => boolean,
  ) => Promise<{ checkouts: Checkout[]; complete: boolean }>;
  /**
   * RN-7 — a node card's checkouts on its node; undefined when this host has no node reads (a switch off); a throw when
   * the card cannot be asked at all (its node deleted, another owner's).
   */
  nodeCheckouts?: (session: object) => NodeCheckouts | undefined;
  /** RN-7 (review R2 of #1611, G1) — what is last known of a node card's checkouts (its stored change document). */
  lastKnown?: (session: object) => readonly KnownCheckout[] | undefined;
  /** How long one card's node may take to answer; past it, the last known facts. */
  nodeTimeoutMs?: number;
  /** The most cards asked on one node in one check; past it, the last known facts. */
  maxPerNode?: number;
}

/**
 * Whether another, not terminated session has a checkout on `owner/name#branch` (the reconcile's `checkedOutElsewhere`):
 * the main cards' folders are scanned here (a scan that could not read every folder counts as shared), and (RN-7) the
 * other node cards are asked through their nodes. Review R2 of #1611 (G1) — no node card counts as shared just for being
 * unreachable (one sleeping Mac must not keep every card on the host from making its new PR current):
 * - a card that cannot be asked at all (its node deleted, another owner's) is skipped;
 * - each node's cards are asked one at a time (a node holds only so many answers at once), nodes side by side;
 * - a node offline, failing, too slow (`nodeTimeoutMs`), or past `maxPerNode` — or an answer from a scan it says was cut
 *   short — is judged by what is last known of the card: its stored change document's checkouts (the branch must
 *   match), else, with no record of them, its placement's repository (the one repository it works in — its branch
 *   cannot be ruled out). Nothing known: not shared.
 * Without node reads (a switch off) no node card runs: none is asked, and their folders are never scanned here.
 */
export function checkedOutElsewhereWith(deps: ElsewhereDeps): ReconcilerDeps['checkedOutElsewhere'] {
  const nodeTimeoutMs = deps.nodeTimeoutMs ?? 10_000;
  const maxPerNode = deps.maxPerNode ?? 20;
  return async (sessionKey, owner, name, branch) => {
    const repo = `${owner}/${name}`.toLowerCase();
    const match = (c: { owner: string; name: string; branch: string }) =>
      `${c.owner}/${c.name}`.toLowerCase() === repo && c.branch === branch;
    const dirs: string[] = [];
    const nodeCards: object[] = [];
    for (const other of deps.others(sessionKey)) {
      const placement = (other as { nodePlacement?: unknown }).nodePlacement;
      if (placement !== undefined && placement !== null) nodeCards.push(other);
      else dirs.push(...sessionDirs(other));
    }
    const scan = await deps.scan(dirs, 100, match);
    if (!scan.complete || scan.checkouts.some(match)) return true;

    /** The card's last known facts: its recorded checkouts' branches, else its placement's repository. */
    const knownShared = (card: object): boolean => {
      const known = deps.lastKnown?.(card) ?? [];
      if (known.length > 0) return known.some((k) => k.repo.toLowerCase() === repo && k.branch === branch);
      return nodePlacementRepo(card) === repo;
    };
    const byNode = new Map<string, Array<{ card: object; node: NodeCheckouts }>>();
    for (const card of nodeCards) {
      let node: NodeCheckouts | undefined;
      try {
        node = deps.nodeCheckouts?.(card);
      } catch {
        continue; // Cannot be asked at all: not this check's to count.
      }
      if (!node) continue;
      const nodeId =
        node.nodeId ?? String((card as { nodePlacement?: { nodeId?: unknown } }).nodePlacement?.nodeId ?? '');
      byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), { card, node }]);
    }
    const askOne = async (node: NodeCheckouts): Promise<{ checkouts: Checkout[]; complete: boolean } | undefined> => {
      if (node.online && !node.online()) return undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          node.workBranches
            ? node.workBranches()
            : node.findCheckouts().then((checkouts) => ({ checkouts, complete: true })),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), nodeTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        return undefined;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const perNode = await Promise.all(
      [...byNode.values()].map(async (cards) => {
        for (const [i, { card, node }] of cards.entries()) {
          const answer = i < maxPerNode ? await askOne(node) : undefined;
          if (answer?.checkouts.some(match)) return true;
          if ((!answer || !answer.complete) && knownShared(card)) return true;
        }
        return false;
      }),
    );
    return perNode.some(Boolean);
  };
}

/** How long `settled` waits at most: past the interval a deferred run waits, plus the run itself. */
export const RECONCILE_SETTLE_MAX_MS = 45_000;

/** The directories a session works in: its own folder, the turn's and the session's cwd, and its source checkouts. */
export function sessionDirs(session: SessionLike | Record<string, unknown>, workingDirectory?: string): string[] {
  const s = session as SessionLike;
  const dirs = [s.sessionWorkingDir, workingDirectory, s.workingDirectory]
    .concat(Array.isArray(s.sourceWorkingDirs) ? s.sourceWorkingDirs : [])
    .filter((d): d is string => typeof d === 'string' && d.length > 0);
  return [...new Set(dirs)];
}

/**
 * RN-7 (review R2 of #1611, G2 · R3, H1) — the repository a node card's placement names (`agent place <node>
 * owner/repo`), lower case; undefined when it names none (a user's own placement, RN-3). When it names one, the card's
 * GitHub lookups (its PRs, their files) are for that repository only, as its turn's git token is (RN-4a); when it names
 * none, they are as for any card (the host's token reaches the same PRs through any main card's turn).
 */
export function nodePlacementRepo(session: object): string | undefined {
  const repo = (session as { nodePlacement?: { repo?: unknown } | null }).nodePlacement?.repo;
  return typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo.toLowerCase() : undefined;
}

/** When the session started: its recorded `startedAt`, else the epoch in its directory's name (`session_<ms>_<id>`). */
export function sessionStartMs(session: SessionLike): number | undefined {
  if (typeof session.startedAt === 'number' && Number.isFinite(session.startedAt)) return session.startedAt;
  for (const dir of [session.sessionWorkingDir, session.workingDirectory]) {
    const m = typeof dir === 'string' ? path.basename(dir).match(/^session_(\d{13})_/) : null;
    if (m) return Number(m[1]);
  }
  return undefined;
}

function pullStatus(p: PullSummary): string {
  if (p.merged_at) return 'merged';
  if (p.draft && p.state !== 'closed') return 'draft';
  return p.state === 'closed' ? 'closed' : 'open';
}

function onCard(session: SessionLike, url: string): boolean {
  const canon = canonicalLinkUrl(url);
  const urls = [session.links?.pr?.url, ...(session.linkHistory?.prs ?? []).map((l) => l?.url)];
  return urls.some((u) => typeof u === 'string' && canonicalLinkUrl(u) === canon);
}

function closingIssues(p: PullSummary, owner: string, name: string): SessionLink[] {
  const out: SessionLink[] = [];
  const seen = new Set<string>();
  for (const url of closingIssueUrls(p.body, owner, name)) {
    const link = classifyLinkUrl(url);
    if (!link || seen.has(link.url)) continue;
    seen.add(link.url);
    out.push(link);
  }
  return out;
}

export function createSessionPrReconciler(deps: ReconcilerDeps): SessionPrReconciler {
  const now = deps.now ?? Date.now;
  const minInterval = deps.minIntervalMs ?? 20_000;
  const inFlight = new Map<string, Promise<void>>();
  const lastRun = new Map<string, number>();
  /** A trigger that came while one ran or within the interval: run once, later, with its latest arguments. */
  const pending = new Map<string, ReconcileArgs>();
  const timers = new Map<string, NodeJS.Timeout>();
  /** `owner/name#branch` → the head sha and PRs of a found answer, and when that read began. */
  const found = new Map<string, { sha: string; pulls: PullSummary[]; at: number }>();
  /** Who waits for a session's reconciles to settle. */
  const waiters = new Map<string, Array<() => void>>();

  const busy = (sessionKey: string) => inFlight.has(sessionKey) || pending.has(sessionKey) || timers.has(sessionKey);
  function wake(sessionKey: string): void {
    if (busy(sessionKey)) return;
    const list = waiters.get(sessionKey);
    waiters.delete(sessionKey);
    for (const w of list ?? []) w();
  }

  async function reconcileOne(sessionKey: string, session: SessionLike, workingDirectory: string): Promise<void> {
    // RN-7 — a node card's checkouts are its node's to read; never this host's folders (an offline node throws: nothing
    // is looked for this time).
    const onNode = session.nodePlacement !== undefined && session.nodePlacement !== null;
    // Review R2 of #1611 (G2 · R3, H1): a placement that names its repository narrows GitHub to it; one that names none
    // (a user's own) is looked up as any card.
    const placementRepo = onNode ? nodePlacementRepo(session) : undefined;
    const node = onNode ? deps.nodeCheckouts?.(session) : undefined;
    if (onNode && !node) return;
    const dirs = sessionDirs(session, workingDirectory);
    if (!node && dirs.length === 0) return;
    const start = sessionStartMs(session);
    const checkouts = node
      ? (await node.findCheckouts()).filter(
          (c) => !placementRepo || `${c.owner}/${c.name}`.toLowerCase() === placementRepo,
        )
      : await deps.findCheckouts(dirs);
    const containsCommit = node
      ? (dir: string, sha: string) => node.containsCommit(dir, sha)
      : (dir: string, sha: string) => deps.containsCommit(dir, sha);
    const asked = new Set<string>();
    let changed = false;
    for (const c of checkouts) {
      // Owner and repo are case-insensitive on GitHub; a branch is not.
      const key = `${c.owner.toLowerCase()}/${c.name.toLowerCase()}#${c.branch}`;
      if (asked.has(key)) continue;
      asked.add(key);
      const cached = found.get(key)?.sha === c.sha ? found.get(key) : undefined;
      let pulls = cached?.pulls;
      // When the read behind these PRs (their bodies' closing refs) began: an older read does not replace newer relations.
      let readAt = cached?.at ?? now();
      if (!pulls) {
        readAt = now();
        const answer = await deps.fetchPulls(c.owner, c.name, c.branch);
        if (!answer) continue;
        if (answer.length > 0) found.set(key, { sha: c.sha, pulls: answer, at: readAt });
        else found.delete(key);
        pulls = answer;
      }
      const candidates: Array<{ link: SessionLink; open: boolean; created: number }> = [];
      const history: SessionLink[] = [];
      const issues: SessionLink[] = [];
      /** .prd/29 — which issues each PR closes: the PR sits under them in the session's issue tree. */
      const relations: IssueTreeNote[] = [];
      for (const p of pulls) {
        const base = classifyLinkUrl(p.html_url);
        if (!base || base.type !== 'pr') continue;
        // `statusCheckedAt`: when the read behind this state began (the tree orders states by it, G1).
        const link: SessionLink = {
          ...base,
          status: pullStatus(p),
          statusCheckedAt: readAt,
          ...(p.title ? { title: p.title } : {}),
        };
        const closes = closingIssues(p, c.owner, c.name);
        issues.push(...closes);
        // The body as read now is the truth: no closing ref clears what an older body said.
        // Only for a PR the link notes above admitted (one the tree holds): a relation never adds a node.
        relations.push({
          kind: 'pr',
          url: link.url,
          // The state as this read saw it, with the read's start: a slower, older collect does not undo it (G1).
          ...(link.status ? { status: link.status, statusReadAt: readAt } : {}),
          rel: { closes: closes.map((l) => l.url) },
          relReadAt: readAt,
          onlyIfPresent: true,
        });
        const created = p.created_at ? Date.parse(p.created_at) : Number.NaN;
        const isNew = start !== undefined && Number.isFinite(created) && created >= start;
        // A candidate for the current link: this checkout's own PR — made after the session started, its head commit in
        // this checkout (a PR someone opened from a branch of the same name is not), and not yet on the card.
        if (isNew && !onCard(session, link.url) && !!p.head_sha && (await containsCommit(c.dir, p.head_sha))) {
          candidates.push({ link, open: link.status !== 'closed' && link.status !== 'merged', created });
        } else {
          history.push(link);
        }
      }
      // Of several, the newest open one is current; and none when another session also checks the branch out.
      candidates.sort((a, b) => Number(b.open) - Number(a.open) || b.created - a.created);
      const ambiguous =
        candidates.length > 0 && (await deps.checkedOutElsewhere(sessionKey, c.owner, c.name, c.branch));
      const current = ambiguous ? [] : candidates.slice(0, 1).map((x) => x.link);
      history.push(...(ambiguous ? candidates : candidates.slice(1)).map((x) => x.link));
      // The awaits above can outlast the session: write only while the key still names it.
      if (!deps.isCurrent(sessionKey, session)) return;
      if (current.length > 0 && deps.noteLinks(sessionKey, current, 'always')) changed = true;
      if (history.length > 0 && deps.noteLinks(sessionKey, history, 'history')) changed = true;
      if (issues.length > 0 && deps.noteLinks(sessionKey, issues, 'history')) changed = true;
      if (relations.length > 0 && deps.noteTree?.(sessionKey, relations)) changed = true;
    }
    if (changed && deps.isCurrent(sessionKey, session)) deps.pushCard(sessionKey);
  }

  function later(sessionKey: string, waitMs: number): void {
    if (timers.has(sessionKey)) return;
    const t = setTimeout(() => {
      timers.delete(sessionKey);
      const next = pending.get(sessionKey);
      pending.delete(sessionKey);
      if (next) trigger(next);
      wake(sessionKey);
    }, waitMs);
    t.unref?.();
    timers.set(sessionKey, t);
  }

  function trigger(args: ReconcileArgs): void {
    const { sessionKey, session, workingDirectory } = args;
    if (inFlight.has(sessionKey)) {
      pending.set(sessionKey, args);
      return;
    }
    const wait = (lastRun.get(sessionKey) ?? Number.NEGATIVE_INFINITY) + minInterval - now();
    if (wait > 0) {
      pending.set(sessionKey, args);
      later(sessionKey, wait);
      return;
    }
    lastRun.set(sessionKey, now());
    const run = reconcileOne(sessionKey, session as SessionLike, workingDirectory)
      .catch((error) => {
        deps.logger?.debug('session PR reconcile failed', { sessionKey, error: (error as Error)?.message });
      })
      .finally(() => {
        inFlight.delete(sessionKey);
        // A trigger that came meanwhile runs once, after the interval.
        if (pending.has(sessionKey))
          later(sessionKey, Math.max(0, (lastRun.get(sessionKey) ?? 0) + minInterval - now()));
        wake(sessionKey);
      });
    inFlight.set(sessionKey, run);
  }

  const reconcile = ((args: ReconcileArgs) => {
    try {
      const { sessionKey, session } = args ?? ({} as ReconcileArgs);
      if (!sessionKey || !session || typeof session !== 'object') return;
      trigger(args);
    } catch (error) {
      deps.logger?.debug('session PR reconcile threw', { error: (error as Error)?.message });
    }
  }) as SessionPrReconciler;
  reconcile.idle = async () => {
    while (inFlight.size > 0) await Promise.all([...inFlight.values()]);
  };
  reconcile.settled = (sessionKey, maxWaitMs = RECONCILE_SETTLE_MAX_MS) =>
    new Promise<void>((resolve) => {
      if (!busy(sessionKey)) return resolve();
      const timer = setTimeout(done, maxWaitMs);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        const list = waiters.get(sessionKey)?.filter((w) => w !== done);
        if (list?.length) waiters.set(sessionKey, list);
        else waiters.delete(sessionKey);
        resolve();
      }
      waiters.set(sessionKey, [...(waiters.get(sessionKey) ?? []), done]);
    });
  return reconcile;
}

// ── The real checkout finder ────────────────────────────────────────────────────────────────────────────────────────
// The scan itself is shared with a node (RN-7, #1538 — `packages/remote-node/src/checkout-dirs.ts`); here it runs with this host's
// git and skips a closed session's folder parked for its background delete (SSOT 2026-11-10 T1).

// Only what git needs: no tokens from the host env, no global or system config (its address rewrites, credential helpers).
const GIT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: process.env.HOME ?? '/tmp',
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(dir: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { timeout: 5000, env: GIT_ENV }, (error, stdout) =>
      resolve(error ? undefined : String(stdout).trim()),
    );
  });
}

const SCAN = { git, skipEntry: isParkedRemoval };

/** Whether the checkout's HEAD contains `sha` (`git merge-base --is-ancestor`); false when the commit is unknown. */
export function gitContainsCommit(dir: string, sha: string): Promise<boolean> {
  return containsCommitWith(git, dir, sha);
}

/**
 * The git checkouts in `dirs`, their immediate children, and the worktrees those repositories list under `dirs` — any
 * branch, any remote (`listCheckoutDirsWith`). Shared by the PR reconcile (#833) and the code-changes collector.
 */
export function listCheckoutDirs(dirs: string[], max = MAX_CHECKOUTS): Promise<{ dirs: string[]; complete: boolean }> {
  return listCheckoutDirsWith(dirs, max, SCAN);
}

/** The work-branch checkouts on a GitHub remote under `dirs` (`scanGitCheckoutsWith`). */
export function scanGitCheckouts(
  dirs: string[],
  max = MAX_CHECKOUTS,
  stop?: (c: Checkout) => boolean,
): Promise<{ checkouts: Checkout[]; complete: boolean }> {
  return scanGitCheckoutsWith(dirs, max, SCAN, stop);
}

/** The work-branch checkouts under `dirs` (see {@link scanGitCheckouts}). */
export async function findGitCheckouts(dirs: string[], max = MAX_CHECKOUTS): Promise<Checkout[]> {
  return (await scanGitCheckouts(dirs, max)).checkouts;
}
