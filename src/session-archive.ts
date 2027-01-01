/**
 * SessionArchiveStore — Persists session metadata to disk on terminate/expire.
 *
 * Trace: docs/current/plans/session-archive/trace.md
 * Issue: #401
 *
 * Sessions are archived as individual JSON files in {DATA_DIR}/archives/.
 * Archive failure never blocks session termination (fire-and-forget with logging).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { storedGoal } from '@soma/slack/goal/machine';
import { sumLiveUsage } from '@soma/slack/live-usage';
import { findTranscriptPath } from '@soma/slack/pipeline/transcript-sanitizer';
import type { TaskUsage } from '@soma/slack/session-usage-math';
import type { SessionIssueTree } from 'somalib/model-commands/session-types';
import { DATA_DIR } from './env-paths';
import { Logger } from './logger';
import { calculateTokenCost } from './metrics/model-registry';
import { isSafePathSegment, normalizeTmpPath } from './path-utils';
import { type UserNodeDirectory, userNodeDirectory } from './remote-node-placement';
import { mirrorUnprovenText, nodeCardMirrorInstalled, transcriptSourceOfAsync } from './remote-node-transcripts';
import type { AgentRegistry } from './session/agent-registry';
import type { TaskLedger } from './session/task-ledger';
import { waitsOnOwner } from './session-owner-wait';
import type { TaskPlanGate } from './task-turn/task-plan';
import type {
  ActivityState,
  ClosedByParent,
  ConversationSession,
  EpicEvent,
  EpicPlan,
  HandoffContext,
  SessionCronJob,
  SessionGoal,
  SessionIncidentRequest,
  SessionInstruction,
  SessionLinkHistory,
  SessionLinks,
  SessionState,
  SessionUsage,
  WorkflowType,
} from './types';

const logger = new Logger('SessionArchiveStore');

/**
 * Archived session snapshot — persisted to disk when a session is terminated or expires.
 * Contains all metadata that would otherwise be lost when the session is deleted from memory.
 */
export interface ArchivedSession {
  // Archive metadata
  archivedAt: number; // Unix ms
  archiveReason: 'terminated' | 'sleep_expired';

  // Session identity
  sessionKey: string;
  sessionId?: string;
  conversationId?: string; // → conversations/{id}.json
  /** Task id (#595) — a revive brings it back. Absent in archives written before it existed. */
  taskId?: string;
  /**
   * A dashboard task of the stack removed in #855 (no Slack thread), keyed `task:<taskId>`:
   * the board's closed column shows it, read-only — there is no thread to revive it into.
   */
  slackless?: true;
  /** E4 ① — the epic relation (validated on revive). */
  kind?: 'epic';
  parentTaskId?: string;
  planNodeId?: string;
  childTaskIds?: string[];
  /** E4 ② — an epic's plan and events (validated on revive). */
  plan?: EpicPlan;
  epicEvents?: EpicEvent[];
  /** E4 ⑦ — a child closed by its epic's close. */
  closedBy?: ClosedByParent;
  /** Plan mode — a plan-mode task's plan gate (validated on revive). */
  taskPlan?: TaskPlanGate;

  // Owner
  ownerId: string;
  ownerName?: string;

  // Session context
  channelId: string;
  threadTs?: string;
  title?: string;
  model?: string;
  workflow?: WorkflowType;

  // Timestamps
  lastActivity: string; // ISO date
  /**
   * When the session started (Unix ms, #833): the turn-end GitHub check counts only PRs created since. A revive keeps
   * it. Absent in archives written before it existed (a revive then has none, rather than the revive time).
   */
  startedAt?: number;

  // Work artifacts
  links?: SessionLinks;
  linkHistory?: SessionLinkHistory;
  /** .prd/29 — the session's issue tree (the 변경점 tab of a closed card shows it). */
  issueTree?: SessionIssueTree;
  instructions?: SessionInstruction[];
  mergeStats?: {
    totalLinesAdded: number;
    totalLinesDeleted: number;
    mergedPRs: Array<{
      prNumber: number;
      /** The PR's URL (since .prd/26): a record without one was written by the old command-output parser. */
      prUrl?: string;
      linesAdded: number;
      linesDeleted: number;
      mergedAt: number;
    }>;
  };

  // Usage snapshot at time of archive
  usage?: SessionUsage;
  /** SSOT 2026-10-26 T3 — what the whole task spent (the closed card's total). */
  taskUsage?: TaskUsage;

  // State at time of archive
  finalState?: SessionState;
  finalActivityState?: ActivityState;
  /**
   * Spec 13 §3.7 — when its work last finished (Unix ms): the switch to idle
   * or waiting, or the archive itself when it was archived mid-turn. Absent
   * when unknown (no state stamp, or an archive written before this field).
   * `lastActivity` moves on user input only, so it cannot say this.
   */
  doneAt?: number;
  /**
   * Z 2026-12-01 — its sleep ran out while it still waited on its owner ({@link waitsOnOwner}): the board lists it in
   * 응답 대기 아카이브, not 완료. Absent otherwise, and in archives written before it existed (the board then reads
   * `finalActivityState`).
   */
  awaitingOwner?: true;

  // Dashboard v2.1 — snapshot so closed sessions still contribute to
  // thread-level totals once the live session is gone from memory.
  busyMs?: number;
  compactionCount?: number;
  summaryTitle?: string;
  /** The one a person gave it. */
  givenTitle?: string;

  // SSOT 2026-10-22 — so a closed card keeps its goals (T6) and tasks (T7/T8).
  goal?: SessionGoal;
  goalHistory?: SessionGoal[];
  /** Goals the owner paused (SSOT 2026-11-06) — they wait for a resume, so a revive brings them back. */
  goalPaused?: SessionGoal[];
  /** Goals queued behind the current one (.prd/39 D11, X11) — a revive brings them back, still queued. */
  goalQueue?: SessionGoal[];
  taskLedger?: TaskLedger;

  // SSOT 2026-10-23 — a closed cron run stays filed under its job.
  cronJob?: SessionCronJob;
  /** #1584 — the cron job whose work went on in it: its goal takes it up again when it is revived. */
  cronWork?: ConversationSession['cronWork'];
  // Spec 12 — so a closed card keeps its subagents.
  agents?: AgentRegistry;

  // SSOT 2026-10-30 T4.2 — what a revive needs to continue the conversation.
  /** The session's cwd: the SDK files its transcript under this directory's encoding. */
  sessionWorkingDir?: string;
  /**
   * Review R2 of #1680 (L3) — the context anchor (the tail of the branch the CLI resumes): after a rollback the dropped
   * branch stays in the transcript, and without the tail a revived card could offer and accept a point on it (the
   * next turn then fails in the CLI). A node card's restore also asks its mirror to hold it.
   */
  contextAnchor?: string;
  /** The commands that were taken: sent again after a revival, they run no second time. */
  answeredSends?: unknown;
  /** Incident ownership: a revived incident session must stay restricted. */
  incidentRequest?: SessionIncidentRequest;
  /** #1531 — a card placed on a node stays placed when revived (never moved to the main host). Kept as it was. */
  nodePlacement?: unknown;
  incidentAttemptFinishedId?: string;
  incidentAttemptPublishedId?: string;
  incidentResultOwedId?: string;
  /**
   * Handoff enforcement state: the context drives the PR-issue precondition
   * (tool-policy) and the budget caps automatic handoffs. A revive restores
   * both as they were; an archive written before they were kept has no
   * `autoHandoffBudget` field (see resolveArchivedResume).
   */
  handoffContext?: HandoffContext;
  autoHandoffBudget?: number;
}

/**
 * Sanitize a session key for use as a filename.
 * Replaces characters unsafe for filenames with hyphens.
 */
function sanitizeKey(sessionKey: string): string {
  return sessionKey.replace(/[^a-zA-Z0-9._-]/g, '-');
}

/** The archive time an append-only archive name carries (`{sanitizedKey}_{archivedAt}.json`), or undefined. */
function archivedAtOfName(file: string): number | undefined {
  const m = /_(\d{13})\.json$/.exec(file);
  return m ? Number(m[1]) : undefined;
}

/**
 * Convert a ConversationSession to an ArchivedSession snapshot.
 */
function archiveDoneAt(session: ConversationSession, now: number): number | undefined {
  if ((session.activityState || 'idle') === 'working') return now;
  const changed = session.activityStateChangedAt;
  return typeof changed === 'number' && Number.isFinite(changed) ? changed : undefined;
}

/** What only the load-time archive of an old record knows (#855): its dashboard-task mark. */
export interface ArchiveMarks {
  slackless?: true;
}

function sessionToArchive(
  session: ConversationSession,
  sessionKey: string,
  reason: 'terminated' | 'sleep_expired',
  marks?: ArchiveMarks,
): ArchivedSession {
  const now = Date.now();
  return {
    archivedAt: now,
    archiveReason: reason,

    sessionKey,
    sessionId: session.sessionId,
    conversationId: session.conversationId,
    taskId: session.taskId,
    slackless: marks?.slackless === true ? true : undefined,
    kind: session.kind,
    parentTaskId: session.parentTaskId,
    planNodeId: session.planNodeId,
    childTaskIds: session.childTaskIds ? [...session.childTaskIds] : undefined,
    plan: session.plan,
    epicEvents: session.epicEvents,
    closedBy: session.closedBy,
    taskPlan: session.taskPlan ? JSON.parse(JSON.stringify(session.taskPlan)) : undefined,

    ownerId: session.ownerId,
    ownerName: session.ownerName,

    channelId: session.channelId,
    threadTs: session.threadTs,
    title: session.title,
    model: session.model,
    workflow: session.workflow,

    lastActivity: session.lastActivity.toISOString(),
    startedAt: session.startedAt,

    // Deep copy mutable objects to capture snapshot
    links: session.links ? JSON.parse(JSON.stringify(session.links)) : undefined,
    linkHistory: session.linkHistory ? JSON.parse(JSON.stringify(session.linkHistory)) : undefined,
    issueTree: session.issueTree ? JSON.parse(JSON.stringify(session.issueTree)) : undefined,
    instructions: session.instructions ? JSON.parse(JSON.stringify(session.instructions)) : undefined,
    mergeStats: session.mergeStats ? JSON.parse(JSON.stringify(session.mergeStats)) : undefined,
    usage: session.usage ? JSON.parse(JSON.stringify(session.usage)) : undefined,
    taskUsage: archivedTaskUsage(session),

    finalState: session.state,
    finalActivityState: session.activityState,
    doneAt: archiveDoneAt(session, now),
    awaitingOwner: reason === 'sleep_expired' && waitsOnOwner(session) ? true : undefined,

    // Dashboard v2.1 — snapshot busy time + compactionCount so thread
    // aggregate keeps rendering historic totals after the live session
    // leaves memory. Fold any open leg first (MAX_LEG_MS cap lives in
    // session-registry; here we take the accumulator at face value since
    // archive is called post endTurn on the happy path).
    busyMs: session.activeAccumulatedMs,
    compactionCount: session.compactionCount,
    summaryTitle: session.summaryTitle,
    givenTitle: session.givenTitle,
    goal: session.goal ? JSON.parse(JSON.stringify(storedGoal(session.goal))) : undefined,
    goalHistory: session.goalHistory ? JSON.parse(JSON.stringify(session.goalHistory)) : undefined,
    goalPaused: session.goalPaused?.length ? JSON.parse(JSON.stringify(session.goalPaused)) : undefined,
    goalQueue: session.goalQueue?.length ? JSON.parse(JSON.stringify(session.goalQueue)) : undefined,
    taskLedger: session.taskLedger ? JSON.parse(JSON.stringify(session.taskLedger)) : undefined,
    cronJob: session.cronJob ? { ...session.cronJob } : undefined,
    cronWork: session.cronWork ? { ...session.cronWork } : undefined,
    agents: session.agents ? JSON.parse(JSON.stringify(session.agents)) : undefined,
    sessionWorkingDir: session.sessionWorkingDir,
    contextAnchor: session.contextAnchor,
    answeredSends: session.answeredSends,
    incidentRequest: session.incidentRequest ? JSON.parse(JSON.stringify(session.incidentRequest)) : undefined,
    // #1531 — as the session holds it (a damaged one too: the options builder refuses it rather than run it here).
    nodePlacement: session.nodePlacement === undefined ? undefined : JSON.parse(JSON.stringify(session.nodePlacement)),
    incidentAttemptFinishedId: session.incidentAttemptFinishedId,
    incidentAttemptPublishedId: session.incidentAttemptPublishedId,
    incidentResultOwedId: session.incidentResultOwedId,
    handoffContext: session.handoffContext ? JSON.parse(JSON.stringify(session.handoffContext)) : undefined,
    autoHandoffBudget: session.autoHandoffBudget,
  };
}

export class SessionArchiveStore {
  private archiveDir: string;
  private dirEnsured = false;

  constructor(baseDir?: string) {
    this.archiveDir = baseDir || path.join(DATA_DIR, 'archives');
  }

  /** Ensure archive directory exists (idempotent). */
  private ensureDir(): void {
    if (this.dirEnsured) return;
    try {
      if (!fs.existsSync(this.archiveDir)) {
        fs.mkdirSync(this.archiveDir, { recursive: true });
      }
      this.dirEnsured = true;
    } catch (err) {
      logger.error('Failed to create archives directory', err);
    }
  }

  /**
   * Get the file path for a given session key.
   * Uses append-only naming: {sanitizedKey}_{timestamp}.json
   * This prevents overwriting when the same thread starts a new session.
   */
  private filePath(sessionKey: string, archivedAt?: number): string {
    const ts = archivedAt || Date.now();
    return path.join(this.archiveDir, `${sanitizeKey(sessionKey)}_${ts}.json`);
  }

  /**
   * Find the most recent archive file for a session key (for load/exists).
   * Returns null if no archive exists.
   */
  private findLatestArchive(sessionKey: string): string | null {
    return this.archiveFiles(sessionKey)[0] ?? null;
  }

  /**
   * A key's archive files, newest first. Exactly `{sanitizedKey}_{digits}.json`:
   * a key that extends this one (`task-c1_x_…`) is another key's file (E4 ③ R1).
   */
  private archiveFiles(sessionKey: string): string[] {
    if (!fs.existsSync(this.archiveDir)) return [];
    const prefix = `${sanitizeKey(sessionKey)}_`;
    try {
      return fs
        .readdirSync(this.archiveDir)
        .filter((f) => f.startsWith(prefix) && /^\d+\.json$/.test(f.slice(prefix.length)))
        .map((f) => ({ f, at: Number(f.slice(prefix.length, -'.json'.length)) }))
        .sort((a, b) => b.at - a.at)
        .map(({ f }) => path.join(this.archiveDir, f));
    } catch {
      return [];
    }
  }

  /**
   * Archive a session to disk.
   * MUST be called before the session is deleted from the Map.
   * Never throws — errors are logged and swallowed; the result says whether the file was written.
   *
   * Trace: Scenario 1 Section 3b, Scenario 2 Section 3a
   */
  archive(
    session: ConversationSession,
    sessionKey: string,
    reason: 'terminated' | 'sleep_expired',
    marks?: ArchiveMarks,
  ): boolean {
    try {
      this.ensureDir();
      const archived = sessionToArchive(session, sessionKey, reason, marks);
      const data = JSON.stringify(archived, null, 2);
      const finalPath = this.filePath(sessionKey, archived.archivedAt);
      const tmpPath = `${finalPath}.tmp`;

      // Atomic write: tmp → rename
      fs.writeFileSync(tmpPath, data, 'utf-8');
      fs.renameSync(tmpPath, finalPath);
      // The newest archive of its task id (#854): a child revived and closed again reads its new spend.
      if (archived.taskId) {
        this.noArchive.delete(archived.taskId);
        this.byTaskId.set(archived.taskId, archived);
      }

      logger.info('Session archived', { sessionKey, reason });
      return true;
    } catch (err) {
      logger.error('Failed to archive session', { sessionKey, error: err });
      // Clean up orphaned tmp file (best-effort)
      try {
        const tmpPath = `${this.filePath(sessionKey, Date.now())}.tmp`;
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore cleanup errors */
      }
      return false;
    }
  }

  /**
   * List archived sessions within a recent time window.
   * Optimized: uses file mtime for pre-filtering to avoid parsing old files.
   *
   * Trace: Scenario 3 Section 3b
   */
  listRecent(maxAgeMs: number): ArchivedSession[] {
    const now = Date.now();
    const cutoff = now - maxAgeMs;
    const results: ArchivedSession[] = [];
    try {
      if (!fs.existsSync(this.archiveDir)) return results;
      const files = fs.readdirSync(this.archiveDir);
      // Kept while a caller's window can still ask for it, and while its file is there.
      this.recentWindowMs = Math.max(this.recentWindowMs, maxAgeMs);
      const present = new Set(files);
      const keepFrom = now - this.recentWindowMs;
      for (const [file, archived] of this.recentByFile) {
        if (!present.has(file) || archived.archivedAt < keepFrom) this.recentByFile.delete(file);
      }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        // The name carries the archive's time (`filePath`): an older one is skipped unread, unstat'ed.
        const named = archivedAtOfName(file);
        if (named !== undefined && named < cutoff) continue;
        let archived = this.recentByFile.get(file);
        if (!archived) {
          const filePath = path.join(this.archiveDir, file);
          // A name without its time (written before the append-only names): its age is the file's.
          if (named === undefined) {
            try {
              if (fs.statSync(filePath).mtimeMs < cutoff) continue;
            } catch {
              continue;
            }
          }
          try {
            archived = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ArchivedSession;
          } catch (err) {
            logger.warn(`Failed to parse archive file: ${file}`, err);
            continue;
          }
          // Only a timed name is never written again (`archive` writes a new one each time).
          if (named !== undefined && archived && typeof archived.archivedAt === 'number') {
            this.recentByFile.set(file, archived);
          }
        }
        if (archived && archived.archivedAt >= cutoff) results.push(archived);
      }
    } catch (err) {
      logger.error('Failed to list archives', err);
    }
    return results;
  }

  /**
   * Recent archives already read, by file name (dashboard perf 2026-11-24). Every board build, board poll and cron
   * lane listed the folder, stat'ed every file and parsed every recent archive again — on dev 1,656 stats and 148
   * parses (8 MB) per cron lane, on the event loop. An archive is written once under a name that carries its time and
   * never rewritten, so a name read once is that archive until its file goes. Shared: callers read it, never change it.
   */
  private readonly recentByFile = new Map<string, ArchivedSession>();
  /** The widest window a caller has listed: an entry older than it is no caller's any more. */
  private recentWindowMs = 0;

  /**
   * The archives written since `since`, newest first, each read when it is asked for. Keeps none and lets other work
   * run between two files: a look through months of archives (6,456 on one bot, 60 MB once parsed) is not worth their
   * memory. Only names that carry their time are looked at.
   */
  async *newestFirst(since: number): AsyncGenerator<ArchivedSession> {
    if (!fs.existsSync(this.archiveDir)) return;
    const files = (await fs.promises.readdir(this.archiveDir))
      .map((file) => ({ file, at: archivedAtOfName(file) ?? 0 }))
      .filter(({ at }) => at > 0 && at >= since)
      .sort((a, b) => b.at - a.at);
    for (const { file } of files) {
      let archived: ArchivedSession | null = null;
      try {
        archived = JSON.parse(await fs.promises.readFile(path.join(this.archiveDir, file), 'utf-8'));
      } catch (err) {
        logger.warn(`Failed to parse archive file: ${file}`, err);
      }
      if (archived) yield archived;
    }
  }

  /**
   * The exact archive a board card names (`archived_<sessionKey>_<archivedAt>`),
   * or null. Never "the latest for the thread": a thread archived twice has two
   * snapshots, and reviving a card must bring back the one it shows. A file
   * whose content names another session is not this card's archive.
   */
  load(sessionKey: string, archivedAt: number): ArchivedSession | null {
    if (!Number.isSafeInteger(archivedAt) || archivedAt <= 0) return null;
    const file = this.filePath(sessionKey, archivedAt);
    try {
      if (!fs.existsSync(file)) return null;
      const archived = JSON.parse(fs.readFileSync(file, 'utf-8')) as ArchivedSession;
      if (!archived || archived.sessionKey !== sessionKey || archived.archivedAt !== archivedAt) return null;
      return archived;
    } catch (err) {
      logger.warn('Failed to read archive file', { sessionKey, archivedAt, error: err });
      return null;
    }
  }

  /**
   * Check if an archive exists for a session key.
   */
  exists(sessionKey: string): boolean {
    return this.findLatestArchive(sessionKey) !== null;
  }

  /**
   * E4 ③ — the newest archive of a session key, or null (unreadable or not
   * this key's). A task keeps its key across revives, so this is its last
   * close; an epic's cost cap reads a closed child's spend from it.
   */
  latest(sessionKey: string): ArchivedSession | null {
    // Newest first; a file that cannot be read, or names another session, is skipped — an
    // older snapshot of this key is still this key's spend (E4 ③ R1).
    for (const file of this.archiveFiles(sessionKey)) {
      try {
        const archived = JSON.parse(fs.readFileSync(file, 'utf-8')) as ArchivedSession;
        if (archived?.sessionKey === sessionKey) return archived;
      } catch (err) {
        logger.warn('Failed to read archive file', { sessionKey, error: err });
      }
    }
    return null;
  }

  /**
   * #1533 (review R3 of #1553) — the newest archive of a session key that is of `conversationId`, or null. A thread keeps
   * every archive of its key (a new conversation may start in it after a close), so "the thread's latest" can be
   * another conversation's: a route asking about one conversation (is its card a node card?) reads that one's own.
   * Unreadable files and files of another key are skipped, as {@link latest} does.
   */
  latestOfConversation(sessionKey: string, conversationId: string): ArchivedSession | null {
    if (!conversationId) return null;
    for (const file of this.archiveFiles(sessionKey)) {
      try {
        const archived = JSON.parse(fs.readFileSync(file, 'utf-8')) as ArchivedSession;
        if (archived?.sessionKey === sessionKey && archived.conversationId === conversationId) return archived;
      } catch (err) {
        logger.warn('Failed to read archive file', { sessionKey, error: err });
      }
    }
    return null;
  }

  /** #854 — archives found by task id (an archive never changes once written; a newer one replaces it). */
  private readonly byTaskId = new Map<string, ArchivedSession>();
  /** #854 — ids a scan found no archive for; cleared for an id when this store archives it. */
  private readonly noArchive = new Set<string>();

  /**
   * #854 — the newest archive of the session that held this task id, or null. A Slack epic's
   * closed child is archived under its thread's key, which its epic does not keep: the epic's
   * cost cap finds the child's spend by its id. Scans the archive folder once per id — a hit or a
   * miss is kept (the tree's gate asks on every spawn, instruction and wake; review #872 fable
   * P2-3). Every archive is written by `archive()`, which keeps both current.
   */
  latestByTaskId(taskId: string): ArchivedSession | null {
    if (!taskId) return null;
    const known = this.byTaskId.get(taskId);
    if (known) return known;
    if (this.noArchive.has(taskId)) return null;
    const found = this.listWithFilter((a) => a?.taskId === taskId);
    if (found.length === 0) {
      this.noArchive.add(taskId);
      return null;
    }
    const newest = found.reduce((a, b) => ((b.archivedAt ?? 0) > (a.archivedAt ?? 0) ? b : a));
    this.byTaskId.set(taskId, newest);
    return newest;
  }

  /**
   * Internal: read and filter archive files with optional mtime pre-filtering.
   */
  private listWithFilter(predicate: (archived: ArchivedSession) => boolean, mtimeCutoffMs?: number): ArchivedSession[] {
    const results: ArchivedSession[] = [];

    try {
      if (!fs.existsSync(this.archiveDir)) return results;

      const files = fs.readdirSync(this.archiveDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;

        const filePath = path.join(this.archiveDir, file);

        // Pre-filter by mtime to skip obviously old files
        if (mtimeCutoffMs !== undefined) {
          try {
            const stat = fs.statSync(filePath);
            if (stat.mtimeMs < mtimeCutoffMs) continue;
          } catch {
            continue;
          }
        }

        try {
          const data = fs.readFileSync(filePath, 'utf-8');
          const archived = JSON.parse(data) as ArchivedSession;
          if (predicate(archived)) {
            results.push(archived);
          }
        } catch (err) {
          logger.warn(`Failed to parse archive file: ${file}`, err);
        }
      }
    } catch (err) {
      logger.error('Failed to list archives', err);
    }

    return results;
  }
}

// ── Revive (SSOT 2026-10-30 T4) ─────────────────────────────

/**
 * What a star / revive did, or why it refused. Shared by the registry (which
 * acts) and the dashboard (which answers the request with it).
 */
export type SessionLifecycleOutcome =
  | { ok: true; sessionKey: string; starred: boolean; revived: boolean }
  | {
      ok: false;
      code:
        | 'not_found'
        | 'forbidden'
        | 'terminated'
        | 'conflict'
        | 'no_conversation'
        | 'transcript_missing'
        | 'invalid_cwd'
        | 'incident_provenance'
        | 'handoff_provenance'
        /** RN-8b (#1626) — a node card whose node's copy of the conversation is not proven (the mirror's reason). */
        | 'mirror_unproven'
        /** RN-8b review R1 (K3) — a node card whose node is deleted, someone else's, or not readable now. */
        | 'node_unavailable';
      message: string;
    };

/** Workflows a forced handoff enters; their sessions carry `handoffContext` (session-initializer). */
const HANDOFF_WORKFLOWS: ReadonlySet<string> = new Set(['z-plan-to-work', 'z-epic-update']);

type ResumeRefusal = Extract<SessionLifecycleOutcome, { ok: false }>;

/** A transcript head holds the cwd in its first lines; this much is plenty. */
const TRANSCRIPT_HEAD_BYTES = 256 * 1024;

/** The SDK's project directory name for a cwd: every non-alphanumeric character becomes `-`. */
function sdkProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** The first `cwd` the transcript records (its head only), or undefined. */
function transcriptCwd(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(TRANSCRIPT_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { cwd?: unknown };
        if (typeof row.cwd === 'string' && row.cwd) return row.cwd;
      } catch {
        // a line cut by the head limit, or not JSON — keep looking
      }
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return undefined;
}

/**
 * A cwd the revived session may run in: a session directory of its owner
 * (`/tmp/<ownerId>/<dir>`, no traversal), whose SDK project directory is the
 * one the transcript lives in — so `resume` finds exactly this conversation.
 */
function provenCwd(candidate: string | undefined, ownerId: string, projectDir: string): string | undefined {
  if (!candidate || !isSafePathSegment(ownerId)) return undefined;
  const cwd = normalizeTmpPath(candidate).replace(/\/+$/, '');
  if (cwd.includes('..') || !cwd.startsWith(`/tmp/${ownerId}/`)) return undefined;
  if (cwd.split('/').filter(Boolean).length < 3) return undefined;
  const resolves = sdkProjectDirName(cwd) === projectDir || sdkProjectDirName(`/private${cwd}`) === projectDir;
  return resolves ? cwd : undefined;
}

/**
 * Whether an archived session can be brought back to continue its
 * conversation, and the cwd it must run in. Never a silent fresh start: no SDK
 * session, no transcript, or a cwd that does not provably resolve to the
 * transcript is a refusal the user sees.
 *
 * The kept `sessionWorkingDir` is the source; an archive written before that
 * field falls back to the cwd the transcript itself records — accepted only
 * when it passes the same proof (owner's /tmp dir, encodes to the transcript's
 * project directory), so it is the SDK's own lookup key, not a guess.
 *
 * An archive from an incident channel without its incident ownership cannot be
 * revived: it would come back as an ordinary, steerable session.
 */
export function resolveArchivedResume(
  archived: ArchivedSession,
  opts: { configDir?: string; incidentChannelIds?: readonly string[] } = {},
): { ok: true; cwd: string } | ResumeRefusal {
  const refused = provenanceRefusal(archived, opts);
  if (refused) return refused;
  const transcript = findTranscriptPath(archived.sessionId as string, opts.configDir);
  if (!transcript) {
    return { ok: false, code: 'transcript_missing', message: '대화 기록(transcript)을 찾을 수 없어 이어갈 수 없어요' };
  }
  const projectDir = path.basename(path.dirname(transcript));
  const cwd = archived.sessionWorkingDir
    ? provenCwd(archived.sessionWorkingDir, archived.ownerId, projectDir)
    : provenCwd(transcriptCwd(transcript), archived.ownerId, projectDir);
  if (!cwd) {
    return { ok: false, code: 'invalid_cwd', message: '세션 작업 폴더가 대화 기록과 맞지 않아 이어갈 수 없어요' };
  }
  return { ok: true, cwd };
}

/**
 * RN-8b (#1626, A50) — {@link resolveArchivedResume} for any card. A node card on a host with the node cards' mirror
 * (both remote-node switches on) is proven by its node's copy, checked first (a copy kept across a main restart too) —
 * never by this host's folder — and comes back with no main folder: its folder is on its node, where its next turn
 * resumes the conversation (the node need not be online now). A copy not proven is refused with the mirror's reason.
 * Any other card — and a node card on a host with no mirror — exactly as before.
 */
export async function resolveArchivedCardResume(
  archived: ArchivedSession,
  opts: { configDir?: string; incidentChannelIds?: readonly string[] } = {},
): Promise<{ ok: true; cwd?: string } | ResumeRefusal> {
  if (archived.nodePlacement === undefined || archived.nodePlacement === null || !nodeCardMirrorInstalled()) {
    return resolveArchivedResume(archived, opts);
  }
  const refused = provenanceRefusal(archived, opts) ?? nodeRefusal(archived);
  if (refused) return refused;
  // The copy must hold the archived context anchor (review R2 of #1680, L3); the node's own file is what resumes.
  const source = await transcriptSourceOfAsync(archived);
  if (source.kind === 'unavailable') {
    return { ok: false, code: 'mirror_unproven', message: mirrorUnprovenText(source.reason) };
  }
  if (source.kind !== 'mirror' || !source.files.has(`${archived.sessionId}.jsonl`)) {
    return { ok: false, code: 'transcript_missing', message: '대화 기록(transcript)을 찾을 수 없어 이어갈 수 없어요' };
  }
  return { ok: true };
}

/**
 * Review R2 of #1680 (L1) — the whole restore of an archived card: its proof ({@link resolveArchivedCardResume}), then —
 * synchronously, right before `commit` (the registry's insert) — a node card's node checked again: a node deleted or
 * handed to someone else while the mirror's proof was awaited never gets the card back.
 */
export async function restoreArchivedCard(
  archived: ArchivedSession,
  opts: { configDir?: string; incidentChannelIds?: readonly string[] },
  commit: (cwd: string | undefined) => SessionLifecycleOutcome,
): Promise<SessionLifecycleOutcome> {
  const proof = await resolveArchivedCardResume(archived, opts);
  if (!proof.ok) return proof;
  const onNode = archived.nodePlacement !== undefined && archived.nodePlacement !== null && nodeCardMirrorInstalled();
  const gone = onNode ? nodeRefusal(archived) : undefined;
  return gone ?? commit(proof.cwd);
}

/**
 * Review R1 of #1680 (K3) — a node card comes back only to a node that is still registered and its owner's: the mirror
 * outlives a deleted node, and a card restored to one would have every turn refused. Offline is fine (A50). Read from
 * the user node directory (both switches on — the mirror is installed only then); none, or a registry that cannot be
 * read, refuses (fail closed).
 */
function nodeRefusal(archived: ArchivedSession): ResumeRefusal | undefined {
  const nodeId = (archived.nodePlacement as { nodeId?: unknown } | null | undefined)?.nodeId;
  let row: ReturnType<UserNodeDirectory['get']>;
  try {
    const directory = userNodeDirectory();
    if (!directory || typeof nodeId !== 'string') throw new Error('no node directory');
    row = directory.get(nodeId);
  } catch {
    return { ok: false, code: 'node_unavailable', message: '노드 등록부를 읽지 못해 지금은 살릴 수 없어요' };
  }
  if (!row || row.revokedAt !== undefined) {
    return { ok: false, code: 'node_unavailable', message: '이 카드의 노드가 삭제되어 살릴 수 없어요' };
  }
  if (row.owner !== archived.ownerId) {
    return { ok: false, code: 'node_unavailable', message: '이 카드의 노드 주인이 카드 주인과 달라 살릴 수 없어요' };
  }
  return undefined;
}

/** What refuses a restore before any transcript is read: no conversation, an incident's or a handoff's provenance. */
function provenanceRefusal(
  archived: ArchivedSession,
  opts: { incidentChannelIds?: readonly string[] },
): ResumeRefusal | undefined {
  if (!archived.sessionId) {
    return { ok: false, code: 'no_conversation', message: '이어갈 대화가 없는 세션이에요 (모델과 대화한 적이 없음)' };
  }
  if (!archived.incidentRequest && opts.incidentChannelIds?.includes(archived.channelId)) {
    return { ok: false, code: 'incident_provenance', message: '인시던트 채널의 세션은 소유 정보 없이 살릴 수 없어요' };
  }
  // A handoff session archived before its handoff state was kept would come
  // back without the PR-issue precondition it ran under. Fail closed.
  if (
    archived.workflow &&
    HANDOFF_WORKFLOWS.has(archived.workflow) &&
    !archived.handoffContext &&
    archived.autoHandoffBudget === undefined
  ) {
    return {
      ok: false,
      code: 'handoff_provenance',
      message: '핸드오프 세션은 핸드오프 정보가 남아 있지 않아 살릴 수 없어요',
    };
  }
  return undefined;
}

// ── Singleton ───────────────────────────────────────────────

let _instance: SessionArchiveStore | null = null;

/**
 * Get the singleton SessionArchiveStore instance.
 */
export function getArchiveStore(): SessionArchiveStore {
  if (!_instance) {
    _instance = new SessionArchiveStore();
  }
  return _instance;
}

/**
 * SSOT 2026-10-26 T3 — the task total a closed card keeps: the committed
 * total plus the calls the running turn already made. A session closed
 * mid-turn is archived before its turn's cleanup folds those calls in (into
 * an object nobody saves any more), so they are taken here, priced at the
 * session model like the rest of the live cost.
 */
function archivedTaskUsage(session: ConversationSession): TaskUsage | undefined {
  const live = sumLiveUsage(session.liveUsage);
  const liveTokens = live.inputTokens + live.outputTokens + live.cacheReadTokens + live.cacheCreateTokens;
  if (!session.taskUsage && liveTokens === 0) return undefined;
  const t: TaskUsage = session.taskUsage
    ? JSON.parse(JSON.stringify(session.taskUsage))
    : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: 0 };
  delete t.pendingFold;
  if (liveTokens > 0) {
    t.inputTokens += live.inputTokens;
    t.outputTokens += live.outputTokens;
    t.cacheReadTokens += live.cacheReadTokens;
    t.cacheCreateTokens += live.cacheCreateTokens;
    const cost = calculateTokenCost(
      session.model,
      live.inputTokens,
      live.outputTokens,
      live.cacheReadTokens,
      live.cacheCreateTokens,
    );
    if (Number.isFinite(cost) && cost > 0) t.costUsd += cost;
  }
  return t;
}
