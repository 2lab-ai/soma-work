/**
 * CronStorage — Persistent cron job storage.
 * Trace: docs/cron-scheduler/trace.md, Scenarios 2-3
 *
 * Stores cron jobs as JSON at the file path supplied by the caller.
 * Pattern: src/metrics/report-scheduler.ts (loadScheduleState/saveScheduleState)
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { StderrLogger } from '../stderr-logger';

const logger = new StderrLogger('CronStorage');

// --- Types ---

/** Execution mode: default runs in the job's own session (its thread, or one its earlier fire opened), queued while busy; fastlane always opens a new thread. */
export type CronMode = 'default' | 'fastlane';

/** Where cron results are delivered. */
export type CronTarget = 'channel' | 'thread' | 'dm';

/**
 * #1665 — where a fire that opens a NEW card runs it, on a host with remote nodes: `main` (the default — stored as no
 * field) keeps it on the main host whatever the owner's default run location says; `node` follows that default.
 */
export type CronRunOn = 'main' | 'node';

/** Model override config attached to a cron job. */
export interface CronModelConfig {
  /**
   * `opus` / `fable` are floating aliases: the job stores only the type and
   * the scheduler resolves it to the latest generation at FIRE time, so a
   * model bump never needs a data migration. `custom` pins `model`.
   */
  type: 'default' | 'opus' | 'fable' | 'fast' | 'custom';
  /** Model identifier for custom type (e.g. "claude-sonnet-4-20250514") */
  model?: string;
}

/**
 * A host-side check a scheduled fire runs before it starts a session: exit 0 fires, exit 1 skips quietly, anything
 * else (or a timeout, or a path outside `SOMA_CRON_PRECHECK_DIR`) does not fire. Set only by editing the jobs file on
 * the host — no storage write path (and so no cron tool) sets, changes or drops it.
 */
export interface CronPrecheck {
  /** Absolute path of an executable inside `SOMA_CRON_PRECHECK_DIR` (after symlinks are resolved). */
  path: string;
  args?: string[];
  /** Default 20 000; capped at 120 000. */
  timeoutMs?: number;
}

export interface CronJob {
  id: string;
  name: string;
  expression: string;
  prompt: string;
  owner: string;
  channel: string;
  threadTs: string | null;
  createdAt: string;
  /**
   * When `expression` last changed (ISO). The scheduler's catch-up never reaches
   * a minute before it, as it never reaches one before `createdAt`. Absent until
   * the first schedule edit.
   */
  scheduleChangedAt?: string;
  lastRunAt: string | null;
  /** Dedup key: YYYY-MM-DDTHH:mm — prevents re-fire within the same minute */
  lastRunMinute: string | null;
  /** @deprecated Use lastRunMinute. Kept for backward compat with existing data. */
  lastRunDate?: string | null;
  /** Execution mode. Omitted = 'default' for backward compat. */
  mode?: CronMode;
  /** Model override. Omitted = 'default' (use session model). */
  modelConfig?: CronModelConfig;
  /** Delivery target. Omitted = 'channel' (new channel message). */
  target?: CronTarget;
  /**
   * #1665 — where a fire that opens a new card runs it. Omitted = main: a node card's token covers one repository and
   * it has no main-host files, so a scheduled job stays on the main host even when the owner's default run location
   * is their node. `node` follows the owner's default run location. A fire into a card that exists runs where that
   * card runs. Read strictly (`=== 'node'`): any other value is main.
   */
  runOn?: CronRunOn;
  /**
   * Non-owner uids the owner allowed to fire this job on demand (`cron run` /
   * the ▶ card button). The fire still runs with OWNER identity — the allowlist
   * only decides who may pull the trigger. Lives on the job, so a rename
   * carries the grants and a delete disposes of them.
   */
  runAllowlist?: string[];
  /**
   * #1584 — channels beside its own thread that a turn of this job may read and post in, through slack-mcp (the bot's
   * token never reaches the turn). A person's id among them is that person's DM with the bot. Only a person sets them
   * (`cron output`): no cron tool of the model's does, and a new job has none. Absent = its own thread only.
   */
  outputChannels?: string[];
  /** Host-only gate run before each SCHEDULED fire (a manual run skips it). See {@link CronPrecheck}. */
  precheck?: CronPrecheck;
  /**
   * A filter checked before each SCHEDULED fire (a manual run skips it), e.g. `claude.subscriptions > 5.0`: true
   * fires, false skips with the values it read in the history. Language: somalib/cron/cron-condition.ts. Unlike a
   * precheck it runs no code, so the owner sets it (cron tools, the dashboard). Absent = always fire.
   */
  condition?: string;
  /**
   * Someone other than the owner last set what the job says or where it goes. It still fires as its owner, but a
   * project's task takes its owner's words only, so the scheduler keeps such a job out of one. The owner saving the
   * prompt makes it theirs again. Absent = the owner's, as in every job stored before the field.
   */
  editedByOther?: true;
  /**
   * The project (ADR 0005) the job works for: a fire's card is that project's task. Set when the job is made, by the
   * host (never from a tool's arguments), and never changed. Whether a fire may run there is asked at each fire.
   */
  projectId?: string;
  /**
   * Who let this one job work in the project, when its owner may not instruct the whole of it. It stands for the words
   * and the schedule they read: a change of those drops it.
   */
  letIn?: { by: string; at: number };
}

/** Unset, null and an empty choice are the same. */
const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** How many channels `cron output` takes for one job, and how many its card names. */
export const MAX_OUTPUT_CHANNELS = 10;

/** Where a job may post: a channel (`C…`, `G…`), or a person (`U…`, `W…`) — their DM with the bot. */
export const isOutputId = (id: unknown): id is string => typeof id === 'string' && /^[CGUW][A-Z0-9_]+$/.test(id);
export const isPersonId = (id: string): boolean => /^[UW]/.test(id);

/**
 * Output channels as they are kept, compared and read: a set of ids, in one order; none is unset. The jobs file is
 * edited by hand too: what is no list of ids declares nothing.
 */
export function outputChannelsOf(channels: unknown): string[] | undefined {
  if (!Array.isArray(channels) || !channels.every(isOutputId)) {
    return undefined;
  }
  return channels.length > 0 ? [...new Set<string>(channels)].sort() : undefined;
}

/** What a fire says (its text starts with the name) and what decides the session it says it in. */
const WORDS_AND_DESTINATION = ['name', 'prompt', 'channel', 'threadTs', 'target', 'mode', 'outputChannels'] as const;
/** What the person who let a job into a project read of it. */
const LET_IN_FOR = [...WORDS_AND_DESTINATION, 'expression', 'condition', 'modelConfig'] as const;

/**
 * A job's precheck as one line (`<path> <args…>`) for read-only listings, or undefined when it has none. The jobs
 * file is hand-edited, so a malformed value still renders instead of throwing.
 */
export function describeCronPrecheck(precheck: unknown): string | undefined {
  if (precheck === undefined) return undefined;
  const p = precheck as Partial<CronPrecheck> | null;
  if (!p || typeof p.path !== 'string') return '(invalid — the job does not fire)';
  const args = Array.isArray(p.args) ? p.args.map(String) : [];
  return [p.path, ...args].join(' ');
}

/** May `userId` fire this job on demand? Owner always may; others need the allowlist. */
export function isRunAllowed(job: CronJob, userId: string): boolean {
  return job.owner === userId || (job.runAllowlist?.includes(userId) ?? false);
}

interface CronData {
  jobs: CronJob[];
}

/**
 * Presence-aware patch for updateJob. Omitted key = no change.
 * `null` on nullable/optional keys = clear the field:
 * - `modelConfig: null` → remove override (fire-time model = creator's current default model)
 * - `target: null` → remove override (deliver as new channel message)
 * - `mode: null` → remove override (default queueing)
 * - `threadTs: null` → clear thread anchor
 * - `outputChannels: null` → its own thread only
 */
export interface CronJobPatch {
  /** Rename. Throws DUPLICATE_NAME when another job of the same owner already uses it. */
  name?: string;
  expression?: string;
  prompt?: string;
  channel?: string;
  threadTs?: string | null;
  mode?: CronMode | null;
  modelConfig?: CronModelConfig | null;
  target?: CronTarget | null;
  /** #1665 — `null` drops the opt-in (a fire's new card runs on the main host). */
  runOn?: CronRunOn | null;
  /** `null` clears every on-demand run grant. */
  runAllowlist?: string[] | null;
  /** #1584 — replaces the list. From a person's command only. */
  outputChannels?: string[] | null;
  /** `null` drops the condition (the job always fires). Validated by the caller (compileCronCondition). */
  condition?: string | null;
}

// --- Execution History Types ---

export interface CronExecutionRecord {
  jobId: string;
  jobName: string;
  executedAt: string;
  /**
   * `skipped` — the job's precheck said there is nothing to do (exit 1), or its condition was false: no session,
   * no post.
   */
  status: 'success' | 'failed' | 'queued' | 'skipped';
  /**
   * `precheck` — the fire stopped at its precheck (skipped, or failed closed). `condition` — it stopped at its
   * condition (skipped: false; failed: it could not be checked) or at its prompt values (failed: not computable).
   */
  executionPath: 'idle_inject' | 'busy_queue' | 'new_thread' | 'dm' | 'thread_reply' | 'precheck' | 'condition';
  error?: string;
  /** Why a fire that did not run did not run, when that is not an error — a condition skip names the values it read. */
  detail?: string;
  sessionKey?: string;
  /**
   * Who pulled the trigger when it was NOT the owner — an allowlisted user or
   * an owner-approved one-off `cron run`. Absent for scheduled fires and for
   * the owner firing their own job.
   */
  triggeredBy?: string;
  /** Fired by hand (Slack ▶, `cron run`, the dashboard's 지금 실행) — the owner's own press too. Absent for a scheduled fire. */
  manual?: true;
  /**
   * How many consecutive precheck (or condition) rows of the same status this row stands for; `executedAt`,
   * `error` and `detail` are the newest. Absent = 1. A job that checks every few minutes would otherwise push its real runs out of the kept history.
   * Not keyed on `error`: a failing script's stderr can carry a timestamp.
   */
  repeats?: number;
}

interface CronHistoryData {
  history: CronExecutionRecord[];
}

const MAX_HISTORY_PER_JOB = 20;

// --- 5-field cron expression matching ---
// The hand-rolled engine (matchesCronExpression / isValidCronExpression /
// isValidCronName) moved verbatim to the shared soma-lib package in v0.3.0
// (src/domain/cron-expression — Step 3 of the convergence roadmap). Re-export
// so every existing import path keeps working unchanged. UTC semantics and
// the B1 timezone contract are pinned by soma-lib's own test suite.
export { isValidCronExpression, isValidCronName, matchesCronExpression } from 'soma-lib';

// --- Storage class ---

export class CronStorage {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Load all jobs from disk. Returns empty on error. */
  private load(): CronData {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        return JSON.parse(raw) as CronData;
      }
    } catch (error) {
      logger.warn('Failed to load cron jobs, returning empty', error);
    }
    return { jobs: [] };
  }

  /** Atomic write: tmp + rename. Pattern: report-scheduler.ts:187-195 */
  private save(data: CronData): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      logger.error('Failed to save cron jobs', error);
      throw error;
    }
  }

  /** Get all jobs. */
  getAll(): CronJob[] {
    return this.load().jobs;
  }

  /** Get jobs for a specific owner. */
  getJobsByOwner(owner: string): CronJob[] {
    return this.load().jobs.filter((j) => j.owner === owner);
  }

  /**
   * Add a new job. Throws on duplicate name for same owner. A `precheck` and `outputChannels` in the input are dropped:
   * the host sets the one (see {@link CronPrecheck}), a person the other, and callers pass tool arguments through here.
   */
  addJob(
    input: Omit<
      CronJob,
      | 'id'
      | 'createdAt'
      | 'lastRunAt'
      | 'lastRunMinute'
      | 'lastRunDate'
      | 'precheck'
      | 'editedByOther'
      | 'outputChannels'
    >,
  ): CronJob {
    const {
      precheck: _hostOnly,
      outputChannels: _personOnly,
      ...job
    } = input as typeof input & {
      precheck?: unknown;
      outputChannels?: unknown;
    };
    const data = this.load();

    // Check duplicate
    const existing = data.jobs.find((j) => j.owner === job.owner && j.name === job.name);
    if (existing) {
      throw new Error(`DUPLICATE_NAME: Cron job '${job.name}' already exists for this user`);
    }

    const newJob: CronJob = {
      ...job,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      lastRunAt: null,
      lastRunMinute: null,
    };

    data.jobs.push(newJob);
    this.save(data);

    logger.info('Cron job created', { id: newJob.id, name: newJob.name, owner: newJob.owner });
    return newJob;
  }

  /** Remove a job by owner + name. Returns true if removed, false if not found. */
  removeJob(owner: string, name: string): boolean {
    const data = this.load();
    const before = data.jobs.length;
    data.jobs = data.jobs.filter((j) => !(j.owner === owner && j.name === name));

    if (data.jobs.length === before) {
      return false; // Not found
    }

    this.save(data);
    logger.info('Cron job deleted', { name, owner });
    return true;
  }

  /**
   * Patch a job addressed by (owner, name). Presence-aware: omitted keys are
   * untouched; `null` clears optional overrides (see CronJobPatch).
   * Bookkeeping fields (id, createdAt, lastRunAt, lastRunMinute, lastRunDate)
   * are always preserved. Returns the updated job, or null if not found.
   *
   * `actor` is the user who makes the change (undefined: nobody known, the viewer token), so that the job can say
   * whose words it carries (`editedByOther`).
   */
  updateJob(owner: string, name: string, patch: CronJobPatch, actor: string | undefined): CronJob | null {
    const data = this.load();
    const job = data.jobs.find((j) => j.owner === owner && j.name === name);
    if (!job) return null;

    const changes = (key: keyof CronJobPatch): boolean => {
      if (patch[key] === undefined) return false;
      if (key !== 'outputChannels') return !sameValue(patch[key], job[key]);
      return !sameValue(outputChannelsOf(patch.outputChannels), outputChannelsOf(job.outputChannels));
    };
    if (actor === job.owner) {
      if (patch.prompt !== undefined) delete job.editedByOther;
    } else if (WORDS_AND_DESTINATION.some(changes)) {
      job.editedByOther = true;
    }
    if (job.letIn && LET_IN_FOR.some(changes)) delete job.letIn;
    if (patch.name !== undefined && patch.name !== job.name) {
      const clash = data.jobs.some((j) => j.owner === owner && j.name === patch.name);
      if (clash) {
        throw new Error(`DUPLICATE_NAME: Cron job '${patch.name}' already exists for this user`);
      }
      job.name = patch.name;
    }
    if (patch.expression !== undefined && patch.expression !== job.expression) {
      job.expression = patch.expression;
      job.scheduleChangedAt = new Date().toISOString();
    }
    if (patch.prompt !== undefined) job.prompt = patch.prompt;
    if (patch.channel !== undefined) job.channel = patch.channel;
    if (patch.threadTs !== undefined) job.threadTs = patch.threadTs;
    if (patch.mode !== undefined) {
      if (patch.mode === null) delete job.mode;
      else job.mode = patch.mode;
    }
    if (patch.modelConfig !== undefined) {
      if (patch.modelConfig === null) delete job.modelConfig;
      else job.modelConfig = patch.modelConfig;
    }
    if (patch.target !== undefined) {
      if (patch.target === null) delete job.target;
      else job.target = patch.target;
    }
    if (patch.runOn !== undefined) {
      if (patch.runOn === null) delete job.runOn;
      else job.runOn = patch.runOn;
    }
    if (patch.runAllowlist !== undefined) {
      if (patch.runAllowlist === null) delete job.runAllowlist;
      else job.runAllowlist = [...new Set(patch.runAllowlist)];
    }
    if (patch.outputChannels !== undefined) {
      const channels = outputChannelsOf(patch.outputChannels);
      if (channels) job.outputChannels = channels;
      else delete job.outputChannels;
    }
    if (patch.condition !== undefined) {
      if (patch.condition === null) delete job.condition;
      else job.condition = patch.condition;
    }

    this.save(data);
    logger.info('Cron job updated', { id: job.id, name: job.name, owner: job.owner });
    return job;
  }

  /** Let one job work in its project (`letIn`), or take that back. Null when the job is gone or has no project. */
  setLetIn(jobId: string, by: string | null): CronJob | null {
    const data = this.load();
    const job = data.jobs.find((j) => j.id === jobId);
    if (!job?.projectId) return null;
    if (by === null) delete job.letIn;
    else job.letIn = { by, at: Date.now() };
    this.save(data);
    logger.info('Cron job let into its project', { id: job.id, by });
    return job;
  }

  /** Remove a project's jobs, or one person's of them. How many went. */
  removeOfProject(projectId: string, owner?: string): number {
    const data = this.load();
    const kept = data.jobs.filter((j) => j.projectId !== projectId || (owner !== undefined && j.owner !== owner));
    const gone = data.jobs.length - kept.length;
    if (!gone) return 0;
    data.jobs = kept;
    this.save(data);
    logger.info('A project’s cron jobs were removed', { projectId, owner, gone });
    return gone;
  }

  /**
   * Add a user to the job's on-demand run allowlist (idempotent).
   * Returns the updated job, or null when the job is gone.
   */
  allowRun(owner: string, name: string, userId: string): CronJob | null {
    return this.mutateAllowlist(
      (j) => j.owner === owner && j.name === name,
      (list) => (list.includes(userId) ? list : [...list, userId]),
    );
  }

  /**
   * Same as {@link allowRun} but addressed by the job's immutable id — the
   * form the grant flow uses, because a job can be renamed between the ask
   * and the owner's click and consent belongs to the JOB, not to a name.
   */
  allowRunById(jobId: string, userId: string): CronJob | null {
    return this.mutateAllowlist(
      (j) => j.id === jobId,
      (list) => (list.includes(userId) ? list : [...list, userId]),
    );
  }

  /** Remove a user from the job's run allowlist. Null when the job is gone. */
  revokeRun(owner: string, name: string, userId: string): CronJob | null {
    return this.mutateAllowlist(
      (j) => j.owner === owner && j.name === name,
      (list) => list.filter((u) => u !== userId),
    );
  }

  /**
   * Read-modify-write of one job's allowlist. Narrow on purpose: it reloads
   * immediately before mutating and writes only that field's new value, so a
   * concurrent writer (the MCP cron server process) can at worst lose this
   * one grant/revoke instead of a whole stale list clobbering theirs.
   */
  private mutateAllowlist(match: (j: CronJob) => boolean, next: (list: string[]) => string[]): CronJob | null {
    const data = this.load();
    const job = data.jobs.find(match);
    if (!job) return null;

    const updated = next(job.runAllowlist ?? []);
    const current = job.runAllowlist ?? [];
    if (updated.length === current.length && updated.every((u, i) => u === current[i])) return job;

    if (updated.length === 0) delete job.runAllowlist;
    else job.runAllowlist = updated;
    this.save(data);
    logger.info('Cron run allowlist updated', { name: job.name, owner: job.owner, allowlist: updated });
    return job;
  }

  /**
   * Advance only the dedup minute: the minute was handled (a precheck skipped it or failed closed) but nothing fired,
   * so `lastRunAt` — the last real fire — stays as it was. Never moves it backwards: a precheck can finish after a
   * fire in a later minute (a manual run) took that minute, and pulling the key back would let the tick fire again.
   */
  markMinuteHandled(jobId: string, now: Date): void {
    const data = this.load();
    const job = data.jobs.find((j) => j.id === jobId);
    if (!job) return;

    const minute = now.toISOString().slice(0, 16);
    if (job.lastRunMinute && job.lastRunMinute >= minute) return;
    job.lastRunMinute = minute;
    this.save(data);
  }

  /** Update lastRunAt and lastRunMinute for a job. */
  updateLastRun(jobId: string, now: Date): void {
    const data = this.load();
    const job = data.jobs.find((j) => j.id === jobId);
    if (!job) return;

    job.lastRunAt = now.toISOString();
    job.lastRunMinute = now.toISOString().slice(0, 16); // YYYY-MM-DDTHH:mm
    this.save(data);
  }

  // --- Execution History ---

  /**
   * History lives in a sibling file. The canonical `cron-jobs.json` maps to
   * `cron-history.json`; ANY other filename derives `<name>-history.json`.
   *
   * The previous `String.replace(/cron-jobs\.json$/…)` silently returned the
   * jobs path itself for every other filename, so the first `addExecution`
   * would write the history array over the jobs array. It only ever appeared
   * benign because the resulting `data.history.push` on a jobs object threw
   * and the caller swallowed it — losing history instead of losing jobs.
   */
  private get historyFilePath(): string {
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    if (base === 'cron-jobs.json') return path.join(dir, 'cron-history.json');
    return path.join(dir, `${base.replace(/\.json$/, '')}-history.json`);
  }

  private loadHistory(): CronHistoryData {
    try {
      if (fs.existsSync(this.historyFilePath)) {
        const raw = fs.readFileSync(this.historyFilePath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<CronHistoryData>;
        // A file that parses but has no `history` array (wrong file, older
        // shape) must not hand callers `undefined` to iterate over.
        return { history: Array.isArray(parsed?.history) ? parsed.history : [] };
      }
    } catch (error) {
      logger.warn('Failed to load cron history, returning empty', error);
    }
    return { history: [] };
  }

  private saveHistory(data: CronHistoryData): void {
    try {
      const dir = path.dirname(this.historyFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = this.historyFilePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
      fs.renameSync(tmp, this.historyFilePath);
    } catch (error) {
      logger.error('Failed to save cron history', error);
    }
  }

  /**
   * Record a cron execution. FIFO trims to MAX_HISTORY_PER_JOB per job.
   * Trace: docs/cron-execution-history/trace.md, S1 + S3
   */
  addExecution(record: Omit<CronExecutionRecord, 'executedAt'>): void {
    const data = this.loadHistory();
    const executedAt = new Date().toISOString();

    // A precheck (or condition) row with the same path and status as the job's newest row replaces it (moved to the
    // end — the newest event). A scheduled fire only: a manual run's row stands on its own.
    let repeats: number | undefined;
    if ((record.executionPath === 'precheck' || record.executionPath === 'condition') && !record.manual) {
      let at = data.history.length - 1;
      while (at >= 0 && data.history[at].jobId !== record.jobId) at--;
      const prev = at >= 0 ? data.history[at] : undefined;
      if (prev?.executionPath === record.executionPath && prev.status === record.status && !prev.manual) {
        repeats = (prev.repeats ?? 1) + 1;
        data.history.splice(at, 1);
      }
    }
    data.history.push({ ...record, executedAt, ...(repeats ? { repeats } : {}) });

    // S3: FIFO trim — keep only last MAX_HISTORY_PER_JOB per job
    const byJob = new Map<string, CronExecutionRecord[]>();
    for (const r of data.history) {
      const arr = byJob.get(r.jobId) || [];
      arr.push(r);
      byJob.set(r.jobId, arr);
    }

    const trimmed: CronExecutionRecord[] = [];
    for (const [, records] of byJob) {
      if (records.length > MAX_HISTORY_PER_JOB) {
        trimmed.push(...records.slice(records.length - MAX_HISTORY_PER_JOB));
      } else {
        trimmed.push(...records);
      }
    }

    data.history = trimmed;
    this.saveHistory(data);
  }

  /**
   * Get execution history, optionally filtered by job name and/or owner.
   * Returns most recent first. Respects limit.
   * Trace: docs/cron-execution-history/trace.md, S2
   */
  getExecutionHistory(name?: string, owner?: string, limit?: number): CronExecutionRecord[] {
    const data = this.loadHistory();
    let results = data.history;

    if (name) {
      results = results.filter((r) => r.jobName === name);
    }

    if (owner) {
      const jobs = this.load().jobs;
      const ownerJobIds = new Set(jobs.filter((j) => j.owner === owner).map((j) => j.id));
      const ownerJobNames = new Set(jobs.filter((j) => j.owner === owner).map((j) => j.name));
      results = results.filter((r) => ownerJobIds.has(r.jobId) || ownerJobNames.has(r.jobName));
    }

    // Most recent first — reverse preserves insertion order for same-timestamp entries
    results = [...results].reverse();

    if (limit && limit > 0) {
      results = results.slice(0, limit);
    }

    return results;
  }
}
