/**
 * The host side of the code-changes collector (.prd/27 §1): which session a run is for, what it reads from that session,
 * and what it writes back — the summary on the session (persisted), the card pushed, the result handed on (metrics).
 * A run writes only while the key still names the same, not terminated session (a close or a /new can land meanwhile).
 *
 * A node card (RN-7, #1538): its checkouts are on its node. With the node reads installed (`nodeCard` — both remote-node
 * switches on) it is collected the same way, into the same document, its node reading the checkouts: its folder on the
 * node is the one root. Its node offline: nothing is collected (the stored document stands; a refresh says
 * `node-offline`). A read that fails part-way writes nothing. Without the node reads, a node card is not collected and
 * nothing of this host is read for it (as before RN-7).
 */

import { NodeOfflineError } from '../agent-runtime/node-placement';
import { type GitHubIssueMeta, type IssueTreeNote, prTreeEntries, refreshIssueEntries } from '../issue-tree/relations';
import { fetchGitHubIssueMeta, fetchGitHubPullDetail, fetchGitHubPullFiles } from '../link-metadata-fetcher';
import { nodePlacementRepo, sessionDirs, sessionStartMs } from '../session-pr-reconciler';
import type { CheckoutInput, CheckoutRead } from './checkout-changes';
import {
  type CollectDeps,
  type CollectResult,
  collectCodeChanges,
  createCodeChangesScheduler,
  type SchedulerOptions,
  sessionRootOf,
} from './collector';
import { type CollectProgress, CollectProgressBook } from './progress';
import { type CodeChangesStore, getCodeChangesStore } from './store';
import type { CodeChangesSummary } from './types';

export interface SessionLike {
  conversationId?: string;
  ownerId?: string;
  ownerName?: string;
  terminated?: boolean;
  startedAt?: number;
  sessionWorkingDir?: string;
  workingDirectory?: string;
  sourceWorkingDirs?: string[];
  links?: { pr?: { url?: string } } | null;
  linkHistory?: { prs?: Array<{ url?: string } | null> } | null;
  codeChanges?: CodeChangesSummary;
  /** #1533 — a card placed on a remote node: its checkouts are there, not here. */
  nodePlacement?: unknown;
}

/** RN-7 — a node card's collect: its folder on its node, and the node's reads of it (`src/remote-node/node-reads.ts`). */
export interface NodeCardCollect {
  /** The card's folder on the node: the collect's one root. */
  readonly folder: string;
  online(): boolean;
  /** Whether the node's agent answers reads (review R1 of #1611): one from before RN-7 is not read at all. */
  answersReads?(): boolean;
  listCheckoutDirs(dirs: string[], max: number): Promise<{ dirs: string[] }>;
  checkoutChanges(input: CheckoutInput): Promise<CheckoutRead | undefined>;
}

export interface CodeChangesServiceDeps<S extends SessionLike> {
  getSessionByKey: (key: string) => S | undefined;
  allSessions: () => Iterable<[string, S]>;
  persist: (key: string) => void;
  pushCard: (key: string) => void;
  /** The result handed on (metrics). Its new commits are marked counted once it returns without throwing. */
  onResult?: (key: string, session: S, result: CollectResult) => void | Promise<void>;
  /**
   * A read broke off at `failedAt`, or got everything (undefined). Not told of a node that is offline — there is nothing
   * to look into — nor of a read that missed something: a PR nobody here may read is missed every time. The tab says both.
   */
  onRead?: (conversationId: string, failedAt: number | undefined) => void;
  store?: CodeChangesStore;
  collect?: Partial<CollectDeps>;
  /**
   * .prd/29 — the session's issue tree: what a collect learned about its PRs (titles, states, the issues they close,
   * stacks) and its GitHub issues (title, state, parent — each read once) goes in.
   */
  issueTree?: {
    note: (key: string, entries: ReadonlyArray<IssueTreeNote>) => boolean;
    /** The GitHub issue URLs the tree has not read yet. */
    toCheck: (key: string) => string[];
  };
  fetchIssue?: (owner: string, repo: string, number: number) => Promise<GitHubIssueMeta | undefined>;
  scheduler?: SchedulerOptions;
  logger?: { debug: (msg: string, meta?: Record<string, unknown>) => void };
  /**
   * RN-7 — a node card's collect through its node (installed with both remote-node switches on); undefined for a card
   * it may not read. Absent: a node card is not collected.
   */
  nodeCard?: (session: S) => NodeCardCollect | undefined;
}

/** How long the dashboard's refresh waits for a run before it answers with what is stored. */
export const REFRESH_WAIT_MS = 20_000;

/** Opening the tab reads nothing again while the last read ended within this long (.prd/49 D6). */
export const FRESH_MS = 15_000;
/** Even the button: a read that ended this moment is the answer, so nobody keeps the host reading without a pause. */
export const FORCE_GAP_MS = 3_000;

/** `started`: a run is on its way (or was already). `fresh`: the last one has just ended. `false`: nothing to read. */
export type StartOutcome = 'started' | 'fresh' | false | 'node-offline' | 'node-unsupported';

/** The PR links on a session's card: the current one, then the history, newest first. */
export function sessionPrUrls(session: SessionLike): string[] {
  const urls = [session.links?.pr?.url, ...[...(session.linkHistory?.prs ?? [])].reverse().map((l) => l?.url)];
  return [...new Set(urls.filter((u): u is string => typeof u === 'string' && u.length > 0))];
}

/** `owner/name` (lower case) of a GitHub PR URL; undefined for anything else. */
function prRepoOf(url: string): string | undefined {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+/i.exec(url);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
}

/**
 * RN-7 (review R2 of #1611, G2 · R3, H1) — a node card's PR links that may be looked up on GitHub: when its placement
 * names a repository, that repository's only (as its turn's git token is narrowed, RN-4a); when it names none (a user's
 * own placement), all of them, as for any card.
 */
export function nodeCardPrUrls(session: SessionLike): string[] {
  const repo = nodePlacementRepo(session);
  return repo ? sessionPrUrls(session).filter((url) => prRepoOf(url) === repo) : sessionPrUrls(session);
}

/** #1533 — a card placed on a remote node. */
function isNodeCard(session: SessionLike): boolean {
  return session.nodePlacement !== undefined && session.nodePlacement !== null;
}

export function createCodeChangesService<S extends SessionLike>(deps: CodeChangesServiceDeps<S>) {
  const store = deps.store ?? getCodeChangesStore();
  const collectDeps: CollectDeps = {
    fetchPullDetail: fetchGitHubPullDetail,
    fetchPullFiles: fetchGitHubPullFiles,
    now: Date.now,
    ...deps.collect,
    store,
  };
  // Commits before this host counted them were the old parser's (CodeChangesStore.countingSince): read once.
  const countingSince = store.countingSince();
  /** What each conversation's collect is doing (.prd/49 §2): the tab says it while a person waits. */
  const book = new CollectProgressBook(collectDeps.now);
  /**
   * The turn's working directory per session key, with the session it belongs to: a `/new` that replaced the session
   * before the run must not hand the old turn's folder to the new conversation (#1299 review).
   */
  const turnDirs = new Map<string, { session: unknown; dir: string }>();

  /** Drops the turn folders of sessions that ended or were replaced: the map lives as long as the daemon. */
  function sweepTurnDirs(): void {
    for (const [key, t] of turnDirs) {
      const live = deps.getSessionByKey(key);
      if (!live || live !== t.session || live.terminated) turnDirs.delete(key);
    }
  }

  /** RN-7 — the node card's collect, or undefined (no node reads, or a card they refuse). */
  function nodeCollectOf(session: S): NodeCardCollect | undefined {
    try {
      return deps.nodeCard?.(session);
    } catch (error) {
      deps.logger?.debug('code-changes: a node card is not read', { error: (error as Error)?.message });
      return undefined;
    }
  }

  async function run(key: string): Promise<void> {
    const session = deps.getSessionByKey(key);
    if (!session || session.terminated || !session.conversationId) {
      turnDirs.delete(key);
      if (session?.conversationId) book.drop(session.conversationId);
      return;
    }
    const { conversationId } = session;
    // #1533 → RN-7 — a node card's checkouts are on its node: read there, never here (and not at all without the reads,
    // or with the node offline — the stored document stands).
    const node = isNodeCard(session) ? nodeCollectOf(session) : undefined;
    if (isNodeCard(session)) {
      turnDirs.delete(key);
      if (!node?.online() || node.answersReads?.() === false) {
        book.drop(conversationId, node && !node.online() ? 'node-offline' : undefined);
        return;
      }
    }
    const turn = turnDirs.get(key);
    const dirs = node
      ? [node.folder]
      : sessionDirs(session as Record<string, unknown>, turn && turn.session === session ? turn.dir : undefined);
    if (dirs.length === 0) {
      book.drop(conversationId);
      return;
    }
    const readFrom = collectDeps.now();
    const progress = book.begin(conversationId);
    const reading: CollectDeps = { ...collectDeps, step: progress.step };
    const result = await collectCodeChanges(
      {
        conversationId,
        owner: { id: session.ownerId ?? '', name: session.ownerName ?? '' },
        sessionRoot: node ? node.folder : (session.sessionWorkingDir ?? sessionRootOf(dirs)),
        dirs,
        startedAt: sessionStartMs(session),
        commitsSince: countingSince,
        // Review R2 of #1611 (G2): a node card's PRs are looked up on GitHub for its placement's repository only.
        prUrls: node ? nodeCardPrUrls(session) : sessionPrUrls(session),
      },
      node
        ? {
            ...reading,
            listCheckoutDirs: (d, max) => node.listCheckoutDirs(d, max),
            checkoutChanges: (input) => node.checkoutChanges(input),
          }
        : reading,
    ).catch((error: unknown) => {
      const offline = error instanceof NodeOfflineError;
      progress.end(false, offline ? { reason: 'node-offline' } : {});
      if (!offline) deps.onRead?.(conversationId, collectDeps.now());
      throw error;
    });
    progress.end(true, { missed: result.missed });
    if (result.missed.length === 0) deps.onRead?.(conversationId, undefined);
    const live = deps.getSessionByKey(key);
    if (live !== session || live.terminated) return;
    session.codeChanges = result.summary;
    deps.persist(key);
    if (deps.issueTree) {
      try {
        // Each PR's relations with the time the read behind them began (stored with the record): a merged record reused
        // from the store replays its own older read — a newer read (the reconciler's) wins over it, and a node recreated
        // since (or a lost delivery) gets them back. A record from before that field: its collect's bound.
        const prs = result.doc.prs;
        // The state comes from the same read as the relations: a reused record (merged, or kept when GitHub did not
        // answer) carries its own older time, so a newer read's state stays (G1). A relation the record does not give
        // moves no time (the tree applies read times per relation given).
        const entries = prTreeEntries(prs).map((e, i) => {
          const readAt = prs[i].relReadAt ?? Math.min(readFrom, prs[i].fetchedAt);
          return { ...e, relReadAt: readAt, statusReadAt: readAt };
        });
        deps.issueTree.note(key, entries);
      } catch (error) {
        deps.logger?.debug('issue tree: PR relations not noted', { key, error: (error as Error)?.message });
      }
    }
    deps.pushCard(key);
    void refreshIssues(key, session);
    // Nothing takes the result: nothing is marked — a consumer installed later still gets every commit and merge.
    if (!deps.onResult) return;
    try {
      await deps.onResult(key, session, result);
    } catch (error) {
      // Not marked: the next collect hands these on again (their metric rows are written first-wins).
      deps.logger?.debug('code-changes onResult threw', { key, error: (error as Error)?.message });
      return;
    }
    store.markCounted(result.doc.conversationId, {
      commits: result.newCommits.map((c) => c.sha),
      merges: result.newMerges.map((p) => p.id),
    });
  }

  /**
   * The session (by key, the instance) whose issue reads are under way: one batch at a time each. A session that replaced
   * it under the same key (`/new`) is not held back by the old one's batch.
   */
  const refreshing = new Map<string, unknown>();

  /** .prd/29 — the tree's GitHub issues not read yet: their titles, states and parents (once each), then the card. */
  async function refreshIssues(key: string, session: S): Promise<void> {
    const tree = deps.issueTree;
    if (!tree || refreshing.get(key) === session) return;
    refreshing.set(key, session);
    try {
      const urls = tree.toCheck(key);
      if (urls.length === 0) return;
      const entries = await refreshIssueEntries(urls, deps.fetchIssue ?? fetchGitHubIssueMeta, Date.now());
      const live = deps.getSessionByKey(key);
      if (live !== session || live.terminated || entries.length === 0) return;
      if (tree.note(key, entries)) deps.pushCard(key);
    } catch (error) {
      deps.logger?.debug('issue tree: issues not read', { key, error: (error as Error)?.message });
    } finally {
      if (refreshing.get(key) === session) refreshing.delete(key);
    }
  }

  const scheduler = createCodeChangesScheduler(run, { logger: deps.logger, ...deps.scheduler });

  /** The live session of a conversation. */
  function keyOf(conversationId: string): [string, S] | undefined {
    for (const [key, s] of deps.allSessions())
      if (s.conversationId === conversationId && !s.terminated) return [key, s];
    return undefined;
  }

  /** The session a collect of the conversation would read (and its node), or why there is none. */
  function readable(
    conversationId: string,
  ): { key: string; node: NodeCardCollect | undefined } | false | 'node-offline' | 'node-unsupported' {
    const live = keyOf(conversationId);
    if (!live) return false;
    const [key, s] = live;
    if (!isNodeCard(s)) return { key, node: undefined };
    const node = nodeCollectOf(s);
    if (!node) return false;
    if (!node.online()) return 'node-offline';
    if (node.answersReads?.() === false) return 'node-unsupported';
    return { key, node };
  }

  return {
    scheduler,
    /** Turn folders held (tests). */
    turnDirCount: () => turnDirs.size,
    /** Turn end: snapshot soon (fire-and-forget). */
    snapshot(args: { sessionKey: string; session?: unknown; workingDirectory?: string }): void {
      if (!args?.sessionKey) return;
      sweepTurnDirs();
      if (args.workingDirectory) {
        turnDirs.set(args.sessionKey, {
          session: args.session ?? deps.getSessionByKey(args.sessionKey),
          dir: args.workingDirectory,
        });
      }
      void scheduler.trigger(args.sessionKey);
    },
    /**
     * The dashboard asked for fresh changes of a conversation: run now for its live session (waiting at most
     * REFRESH_WAIT_MS). False when no live session holds the conversation (a closed card shows what is stored), or a
     * node card does and there are no node reads (#1533 — nothing here to collect). RN-7: `node-offline` when a node
     * card's node is not online (before the run, or once it is over) — the stored document is what there is;
     * `node-unsupported` when its node's agent predates the reads (review R1 of #1611 — nothing is asked of it).
     */
    async refresh(
      conversationId: string,
      waitMs = REFRESH_WAIT_MS,
    ): Promise<boolean | 'node-offline' | 'node-unsupported'> {
      const found = readable(conversationId);
      if (typeof found !== 'object') return found;
      const { key, node } = found;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        scheduler.trigger(key, { immediate: true }),
        new Promise<void>((r) => {
          timer = setTimeout(r, waitMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (node && !node.online()) return 'node-offline';
      return true;
    },
    /**
     * The same, asked without waiting (.prd/49 D1, D6): a run that is under way or just ended is the answer; else one
     * starts, before the runs nobody watches. `force`: a person pressed the button — a run that has ended is not enough.
     * What it does is told by {@link progress}.
     */
    start(conversationId: string, opts: { force?: boolean } = {}): StartOutcome {
      const found = readable(conversationId);
      if (typeof found !== 'object') return found;
      const { key } = found;
      const due = scheduler.stateOf(key);
      if (due?.state === 'running') return 'started';
      // Fresh only while nothing new is to be read: a turn that has just ended has its own run coming.
      const last = due ? undefined : book.of(conversationId);
      // One that could not read everything is worth asking again sooner.
      const gap = opts.force || last?.missed ? FORCE_GAP_MS : FRESH_MS;
      if (last?.state === 'done' && collectDeps.now() - (last.endedAt ?? 0) < gap) return 'fresh';
      book.queued(conversationId);
      void scheduler.trigger(key, { urgent: true });
      return 'started';
    },
    /** What the conversation's collect is doing, or did last; `ahead` — while it waits, the runs before it. */
    progress(conversationId: string): (CollectProgress & { ahead?: number }) | undefined {
      const run = book.of(conversationId);
      if (run?.state !== 'queued') return run;
      const key = keyOf(conversationId)?.[0];
      const line = key === undefined ? undefined : scheduler.stateOf(key);
      if (line) return line.state === 'waiting' ? { ...run, ahead: line.ahead } : run;
      // Nothing waits for it any more (its session ended meanwhile): it is not coming.
      book.drop(conversationId);
      return undefined;
    },
  };
}

export type CodeChangesService = ReturnType<typeof createCodeChangesService>;
