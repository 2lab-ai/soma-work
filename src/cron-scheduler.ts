/**
 * CronScheduler — Polls every 60s, matches cron expressions for every minute since
 * the last evaluated one (bounded catch-up), injects synthetic messages.
 * Trace: docs/archive/features/cron-scheduler/trace.md, Scenarios 4-6
 *
 * Pattern: src/metrics/report-scheduler.ts (setInterval polling)
 * Pattern: src/slack-handler.ts:745-762 (autoResumeSession synthetic message)
 */

import {
  checkCronPromptValues,
  compileCronCondition,
  describeCronVariables,
  evaluateCronExpr,
  renderCronPrompt,
} from 'somalib/cron/cron-condition';
import {
  type CronExecutionRecord,
  type CronJob,
  type CronModelConfig,
  type CronStorage,
  matchesCronExpression,
} from 'somalib/cron/cron-storage';
import { auxModelFor } from './agent-runtime/aux-model';
import { getCronPrecheckDir } from './config';
import { type CronVariablesRead, readCronVariables } from './cron-condition-vars';
import { type CronPrecheckOutcome, runCronPrecheck } from './cron-precheck';
import { HostTurnNotTakenError } from './host-turn-not-taken';
import { Logger } from './logger';
import { projectStopOf } from './projects/crons';
import { projectMembershipOf } from './projects/turn';
import { projectVault } from './projects/vault';
import { buildWorkSessionKey } from './session-identity';
import type { SessionRegistry } from './session-registry';
import type { ConversationSession } from './types';
import { MODEL_ALIASES, userSettingsStore } from './user-settings-store';

const logger = new Logger('CronScheduler');
const POLL_INTERVAL_MS = 60_000; // 1 minute
/** How often a queued fire looks whether its card's slot is free, once the card went idle. */
const SLOT_LOOK_MS = 1_000;
/**
 * How far back a tick catches up on minutes it did not evaluate (a tick dropped
 * while the previous one was still running, or a timer that fired late across a
 * minute boundary). Bounded so a host that slept for hours does not replay the
 * whole gap.
 */
const MAX_CATCH_UP_MINUTES = 60;
const MINUTE_MS = 60_000;

/** Synthetic message event matching slack-handler's MessageEvent shape */
export interface SyntheticMessageEvent {
  user: string;
  channel: string;
  thread_ts?: string;
  ts: string;
  text: string;
  /** Marks as synthetic — treated as direct command not user input */
  synthetic?: boolean;
  /** Skip dispatch (workflow classification) — go straight to default workflow */
  skipDispatch?: boolean;
  /** Model override for cron jobs with non-default model config */
  modelOverride?: string;
  /** Effort that goes with `modelOverride` (Grok's `fast` tier lowers effort instead of the model). */
  effortOverride?: string;
  /**
   * The job behind this fire (SSOT 2026-10-23 T1): a session the fire creates
   * is named after it and filed under it on the dashboard.
   */
  cron?: { jobId: string; jobName: string };
  /** The project the card this fire opens belongs to (`CronJob.projectId`). Host-only. */
  projectId?: string;
  /**
   * Slack files the turn carries (a goal's files on the first turn the loop runs for it — the pipeline downloads them
   * like a person's attachments).
   */
  files?: import('./slack/session-goal').SessionGoalFile[];
  /** Route context — skipAutoBotThread prevents duplicate root message creation */
  routeContext?: {
    skipAutoBotThread?: boolean;
    /** Main parity — a cron fire: the job owner's own stored prompt (on a node card it is the owner's turn). */
    cronFire?: boolean;
    /**
     * #1665 — the job opted into the node (`runOn: 'node'`): a new card this fire opens follows the owner's default
     * run location. Without it the planner keeps a cron fire's new card on the main host. Host-only.
     */
    cronRunsOnNode?: boolean;
    /** Who let this one job work in its project (`CronJob.letIn`): the task it opens is let in by them. Host-only. */
    cronLetInBy?: string;
    /** The text goes to the model as-is: no command routing, no `!`/`%` parsing (a host turn's own words). */
    verbatimPrompt?: boolean;
    /** A host turn, never the user's answer. */
    hostTurn?: boolean;
    /** #1584 — with `hostTurn`: the host's own word that the card goes on (`pipeline/types.ts`). */
    cardWake?: 'work' | 'turn';
    /** Goal auto-continuation marker — never supersede a live turn (M2). */
    goalContinuation?: boolean;
    /**
     * #893 — this continuation spent one of this goal's continuations (a
     * `continue` verdict) at this intent epoch. A continuation the busy slot
     * drops gives it back while that goal and epoch are still live.
     */
    goalContinuationSpent?: { goalId: string; epoch: number };
    /** Held by the host until its owner had a free slot (pr-watch): the per-user task queue lets it through. */
    userTaskReady?: boolean;
  };
}

/** Callback type for injecting messages into the handleMessage pipeline */
export type MessageInjector = (event: SyntheticMessageEvent) => Promise<void>;

/** Callback type for creating a new bot-initiated thread */
export type ThreadCreator = (channel: string, text: string) => Promise<string | undefined>;

/** Callback type for sending a DM to a user */
export type DmSender = (userId: string, text: string) => Promise<void>;

/** Callback type for posting a reply in an existing thread */
export type ThreadReplier = (channel: string, threadTs: string, text: string) => Promise<void>;

export interface CronSchedulerDeps {
  storage: CronStorage;
  sessionRegistry: SessionRegistry;
  messageInjector: MessageInjector;
  threadCreator: ThreadCreator;
  /** Optional: sends DM to user. Required for target='dm'. */
  dmSender?: DmSender;
  /** Optional: posts reply in existing thread. Required for target='thread'. */
  threadReplier?: ThreadReplier;
  /** Whether a host turn would start in the thread now: its slot is free (default: yes). */
  isHostTurnFree?: (channel: string, threadTs: string | undefined) => boolean;
  /** Reads the values a condition or a prompt value names (default: the clock + llmux capacity). */
  readVariables?: (names: readonly string[], at: Date) => Promise<CronVariablesRead>;
}

/** What a job's condition says about a scheduled fire. `vars` are the values it read — the prompt uses them too. */
type ConditionVerdict =
  | { kind: 'fire'; vars: Record<string, number> }
  | { kind: 'skip'; detail: string }
  | { kind: 'error'; reason: string };

/** The job with its prompt values written in and the values it used, or why they could not be. */
type FilledPrompt = { ok: true; job: CronJob; vars?: Record<string, number> } | { ok: false; reason: string };

/**
 * A fire waiting for its session to go idle. It was decided when it was due, so it runs with the values its fire
 * read (`vars`) — the drain reads nothing, and nothing can change the session between the idle and the inject.
 * `pressedBy` — who fired it by hand (absent for a scheduled fire).
 */
interface QueuedFire {
  job: CronJob;
  /** The card it waits for: closed, or replaced by another one in its thread, the fire goes with it. */
  card: ConversationSession;
  vars?: Record<string, number>;
  pressedBy?: string;
}

/** Why a queued fire does not run at its drain. */
type QueuedStop = { status: 'skipped'; detail: string } | { status: 'failed'; error: string };

// Get current minute string in YYYY-MM-DDTHH:mm format for dedup.
// Prevents re-fire within the same calendar minute while allowing
// multi-fire-per-day crons (e.g. every 15 min).
function minuteKey(epochMinute: number): string {
  return new Date(epochMinute * MINUTE_MS).toISOString().slice(0, 16);
}

/**
 * Resolve model override string from CronModelConfig. undefined = use session default.
 * `opus` / `fable` read MODEL_ALIASES on every fire, so they follow the latest
 * generation without rewriting stored jobs. `fast` is the `sonnet` aux tier of
 * the job creator's (`owner`) default model, also resolved on every fire:
 * Claude → `sonnet`, Codex → `terra`, Grok → `grok` (agent-runtime/aux-model.ts).
 * Grok has one model line, so its tier lowers effort instead — see
 * `resolveEffortOverride`, which every fire sends beside this override.
 *
 * A `custom` id is resolved through the store on every fire, like typed input
 * (static allow-list, aliases, llmux catalog overlay; refusals win). A stored
 * id that is refused (the retired gpt-5.5, a fake grok `[1m]`) or no longer
 * resolves yields `undefined`, so the fire runs on the creator's default
 * instead of sending llmux a model it cannot serve. The cron MCP server and
 * older jobs store `model_name` verbatim, so this is the one place that can
 * guarantee it.
 */
export function resolveModelOverride(config?: CronModelConfig, owner?: string): string | undefined {
  if (!config || config.type === 'default') return undefined;
  if (config.type === 'opus') return MODEL_ALIASES.opus;
  if (config.type === 'fable') return MODEL_ALIASES.fable;
  if (config.type === 'fast') return auxModelFor('sonnet', { userId: owner }).model;
  if (config.type === 'custom' && config.model) {
    const resolved = userSettingsStore.resolveModelInput(config.model);
    if (!resolved) {
      logger.warn(`cron custom model "${config.model}" does not resolve — the fire uses the default model instead`, {
        owner,
      });
    }
    return resolved ?? undefined;
  }
  return undefined;
}

/**
 * The effort that goes with `resolveModelOverride`. Only the `fast` tier sets
 * one, and only when the tier is served by lowering effort (Grok → `medium`);
 * Claude and Codex tiers are smaller models and keep the session's effort.
 */
export function resolveEffortOverride(config?: CronModelConfig, owner?: string): string | undefined {
  return config?.type === 'fast' ? auxModelFor('sonnet', { userId: owner }).effort : undefined;
}

/** The structured origin every injected fire carries. */
function cronOrigin(job: CronJob): { jobId: string; jobName: string } {
  return { jobId: job.id, jobName: job.name };
}

/** A session a fire may be injected into: live and not sleeping. */
function isAwake(session: ConversationSession): boolean {
  return session.isActive && session.state !== 'SLEEPING';
}

/** The session was opened by an earlier fire of this job (the dashboard's CRON-lane rule, cron-view.ts). */
function openedByJob(session: ConversationSession, job: CronJob): boolean {
  const stamp = session.cronJob;
  if (!stamp) return false;
  return stamp.id ? stamp.id === job.id : stamp.name === job.name;
}

/**
 * A project's task takes its owner's words only, and every fire speaks as the job's owner: a job someone else last
 * worded or moved stays out of one. Asked wherever a fire is about to go into a session.
 */
function keptOut(job: CronJob, session: ConversationSession): boolean {
  return !!job.editedByOther && projectMembershipOf(session.taskId) !== undefined;
}

/** Whether a fire of this job may go into this session: awake, and the job's own ({@link CronScheduler.findSession}). */
function isOwn(job: CronJob, session: ConversationSession): boolean {
  if (session.ownerId !== job.owner || session.channelId !== job.channel || !isAwake(session)) return false;
  if (keptOut(job, session) || !ofItsProject(job, session)) return false;
  return job.threadTs ? session.threadTs === job.threadTs : openedByJob(session, job);
}

const KEPT_OUT_DETAIL =
  '다른 사람이 고친 잡이라 프로젝트 작업에서 실행하지 않습니다. 잡의 주인이 프롬프트를 고쳐 저장하면 다시 실행합니다';

function activityMs(session: ConversationSession): number {
  const t =
    session.lastActivity instanceof Date ? session.lastActivity.getTime() : Date.parse(String(session.lastActivity));
  return Number.isFinite(t) ? t : 0;
}

/**
 * The route every injected fire carries. #1665 — only a job that opted into the node (`runOn: 'node'`, read strictly)
 * carries `cronRunsOnNode`; the planner keeps any other fire's new card on the main host.
 */
function cronRoute(
  job: Pick<CronJob, 'runOn' | 'projectId' | 'letIn'>,
): NonNullable<SyntheticMessageEvent['routeContext']> {
  return {
    skipAutoBotThread: true,
    cronFire: true,
    // A project's task runs on the main host.
    ...(job.runOn === 'node' && !job.projectId ? { cronRunsOnNode: true } : {}),
    ...(job.projectId && job.letIn ? { cronLetInBy: job.letIn.by } : {}),
  };
}

/** Whether a session is of the project the job works for; a job of no project takes any of its owner's. */
function ofItsProject(job: CronJob, session: ConversationSession): boolean {
  if (!job.projectId) return true;
  const membership = projectMembershipOf(session.taskId);
  return (
    membership?.kind === 'project' &&
    membership.project.id === job.projectId &&
    projectVault().mayInstruct(membership.project, job.owner, session.taskId)
  );
}

/** The text a fire injects / posts. */
function cronText(job: CronJob): string {
  return `[cron:${job.name}] ${job.prompt}`;
}

export class CronScheduler {
  private deps: CronSchedulerDeps;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pendingCronQueue: Map<string, QueuedFire[]> = new Map();
  /** The next look at a card whose queued fires wait for its slot, by session key: one at a time. */
  private slotLooks: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private stopped = false;
  private isRunning = false;
  /**
   * Jobs whose scheduled fire is still running (its turn has not ended). A tick launches a fire and moves on — it
   * never waits for the turn — so one long job cannot hold the others past the catch-up window; this set keeps a
   * job from being fired again on top of its own running turn.
   */
  private inFlight: Set<string> = new Set();
  /** Fires launched by ticks whose turns have not ended yet. */
  private runs: Set<Promise<void>> = new Set();
  /** Last epoch minute a completed tick evaluated; null until the first tick. */
  private lastEvaluatedMinute: number | null = null;

  constructor(deps: CronSchedulerDeps) {
    this.deps = deps;
  }

  /**
   * Start the scheduler. Polls every 60 seconds.
   * Pattern: src/metrics/report-scheduler.ts:95-105
   */
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    logger.info('CronScheduler started');
    // Fire immediately on start, then every 60s
    this.tick().catch((err) => logger.error('Initial tick failed', { error: err?.message }));
    this.timer = setInterval(() => this.tick(), POLL_INTERVAL_MS);
  }

  /**
   * Stop the scheduler.
   */
  stop(): void {
    this.stopped = true;
    for (const look of this.slotLooks.values()) clearTimeout(look);
    this.slotLooks.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('CronScheduler stopped');
    }
  }

  /**
   * Manually fire a job NOW through the exact same execution path a scheduled
   * fire takes (target/mode/model resolution, session inject/queue/new-thread,
   * execution history, lastRun bookkeeping). Used by the cron card's ▶ button —
   * this is a REAL cron firing, not a model-side simulation.
   *
   * `triggeredBy` names the user who pulled the trigger when that is NOT the
   * owner (an allowlisted user, or an owner-approved one-off). The job still
   * runs with the owner's identity; the attribution exists so cron history can
   * answer "who fired this" — the one question a permission feature must not
   * leave to the log file.
   */
  async runJobNow(
    owner: string,
    name: string,
    opts?: { triggeredBy?: string },
  ): Promise<{ ok: boolean; message: string }> {
    let job: CronJob | undefined;
    try {
      job = this.deps.storage.getJobsByOwner(owner).find((j) => j.name === name);
    } catch (error: any) {
      return { ok: false, message: `storage read failed: ${error?.message}` };
    }
    if (!job) {
      return { ok: false, message: `Cron job '${name}' not found` };
    }
    const now = new Date();
    try {
      logger.info('Manual cron fire', { name: job.name, owner: job.owner, triggeredBy: opts?.triggeredBy });
      // A fire by hand always carries who pressed it (the owner when the caller did not say), so the history
      // marks it manual; recordExecution keeps the name only when it is not the owner.
      const pressedBy = opts?.triggeredBy ?? job.owner;
      // Delivery helpers record failures internally and report via the return
      // status — surface that here so the ▶ button never claims success on a
      // swallowed Slack delivery error.
      const result = await this.executeJob(job, now, pressedBy);
      return result.ok
        ? { ok: true, message: result.detail }
        : { ok: false, message: result.reason ?? `delivery failed (${result.detail}) — cron history 확인` };
    } catch (error: any) {
      logger.error('Manual cron fire failed', { name: job.name, error: error?.message });
      this.recordExecution(job, 'failed', 'idle_inject', undefined, error?.message, opts?.triggeredBy ?? job.owner);
      return { ok: false, message: error?.message ?? 'unknown error' };
    }
  }

  /**
   * Open a bot thread in `channel` and run `text` there as `owner` — the path a scheduled fire takes, so the
   * session is the owner's. An environment user's skill that another user asked for (and an admin approved) runs
   * this way (env-access). `onOpened` gets the root ts as soon as the thread exists; resolves with it once the
   * turn ends, or undefined when Slack returned no ts. No job opts it into the node (#1665): its card runs on the
   * main host.
   */
  async runAsUserInNewThread(input: {
    owner: string;
    channel: string;
    rootText: string;
    text: string;
    onOpened?: (rootTs: string) => void;
  }): Promise<string | undefined> {
    const rootTs = await this.deps.threadCreator(input.channel, input.rootText);
    if (!rootTs) return undefined;
    input.onOpened?.(rootTs);
    await this.deps.messageInjector({
      user: input.owner,
      channel: input.channel,
      thread_ts: rootTs,
      ts: `${Date.now() / 1000}`,
      text: input.text,
      synthetic: true,
      skipDispatch: true,
      routeContext: { skipAutoBotThread: true, cronFire: true },
    });
    return rootTs;
  }

  /**
   * Main tick: evaluate all cron jobs against every minute since the last
   * evaluated one, up to now. A job whose minute fell between two ticks (the
   * timer fired late across a minute boundary) fires late instead of never.
   * Several missed minutes of one job coalesce into a single fire. Due fires are
   * launched, not awaited: a long turn never holds the other jobs (see `launch`).
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 4, Section 3a
   */
  async tick(): Promise<void> {
    // Guard against overlapping ticks (setInterval can fire while previous tick is still running).
    // The dropped tick's minutes are caught up by the next tick that runs.
    if (this.isRunning) {
      logger.debug('Tick skipped — previous tick still running');
      return;
    }
    this.isRunning = true;

    const now = new Date();
    const nowMinute = Math.floor(now.getTime() / MINUTE_MS);
    const oldestAllowed = nowMinute - MAX_CATCH_UP_MINUTES + 1;
    const firstMinute =
      this.lastEvaluatedMinute === null ? nowMinute : Math.max(this.lastEvaluatedMinute + 1, oldestAllowed);
    if (this.lastEvaluatedMinute !== null && this.lastEvaluatedMinute + 1 < oldestAllowed) {
      logger.warn('Cron catch-up window exceeded — older minutes not replayed', {
        from: minuteKey(this.lastEvaluatedMinute + 1),
        to: minuteKey(oldestAllowed - 1),
      });
    }

    try {
      let jobs: CronJob[];
      try {
        jobs = this.deps.storage.getAll();
      } catch (error: any) {
        logger.error('Failed to load cron jobs', { error: error?.message });
        return;
      }

      for (const listed of jobs) {
        let job = listed;
        try {
          if (this.findDueMinute(job, firstMinute, nowMinute) === null) continue;
          // Re-read before firing: an earlier job of this tick may have awaited
          // a whole turn, long enough for a run-now, an edit or a delete to land.
          const current = this.deps.storage.getAll().find((j) => j.id === listed.id);
          if (!current) continue;
          job = current;
          const dueMinute = this.findDueMinute(job, firstMinute, nowMinute);
          if (dueMinute === null) continue;

          if (this.inFlight.has(job.id)) {
            logger.warn('Cron job still running from an earlier fire — this fire is skipped', {
              name: job.name,
              owner: job.owner,
              scheduledMinute: minuteKey(dueMinute),
            });
            continue;
          }

          logger.info('Cron job due', {
            name: job.name,
            owner: job.owner,
            channel: job.channel,
            ...(dueMinute < nowMinute ? { scheduledMinute: minuteKey(dueMinute) } : {}),
          });

          // Launch, do not wait: a fire into a new thread resolves only when its turn ends (hours, for a long
          // daily job), and waiting here would hold every other job past the catch-up window.
          this.launch(job, now);
        } catch (error: any) {
          this.recordTickFailure(job, now, error);
        }
      }
      this.lastEvaluatedMinute = nowMinute;
    } finally {
      this.isRunning = false;
    }
  }

  /** Run one scheduled fire in the background; the job counts as running until its turn ends. */
  private launch(job: CronJob, now: Date, fire: () => Promise<unknown> = () => this.fireScheduled(job, now)): void {
    this.inFlight.add(job.id);
    const run: Promise<void> = fire()
      .then(() => undefined)
      .catch((error: any) => this.recordTickFailure(job, now, error))
      .finally(() => {
        this.inFlight.delete(job.id);
        this.runs.delete(run);
      });
    this.runs.add(run);
  }

  /**
   * A scheduled fire. A job with a condition checks it first and fires only when it is true (false = skipped, with
   * the values it read; not checkable = fails closed). A job with a precheck then runs it and starts a session only
   * when it exits 0 (exit 1 = no work, skipped quietly; anything else fails closed). A manual run (`runJobNow`) is a
   * person asking and consults neither.
   */
  private async fireScheduled(job: CronJob, now: Date): Promise<void> {
    let vars: Record<string, number> | undefined;
    if (job.condition !== undefined) {
      const verdict = await this.checkCondition(job, now);
      if (verdict.kind !== 'fire') {
        this.recordConditionStop(job, now, verdict);
        return;
      }
      vars = verdict.vars;
    }
    if (job.precheck !== undefined) {
      const outcome = await runCronPrecheck(job.precheck, getCronPrecheckDir());
      if (outcome.kind !== 'fire') {
        this.recordPrecheckStop(job, now, outcome);
        return;
      }
    }
    if (job.condition !== undefined || job.precheck !== undefined) {
      // A gate can take a while: fire the job as it is now — a delete or an edit may have landed meanwhile, and a
      // fire that landed meanwhile (a manual run) already took this turn. Every await below is followed by this
      // same look, so no read can slip a fire past a manual run or an edited condition.
      const firstMinute = job.lastRunMinute;
      let checked = job.condition;
      for (let look = 0; ; look++) {
        const current = this.deps.storage.getAll().find((j) => j.id === job.id);
        if (!current) return;
        if (current.lastRunMinute !== firstMinute) {
          logger.info('Cron job fired while its precheck or condition ran — this fire is dropped', { name: job.name });
          return;
        }
        if (current.condition === undefined || current.condition === checked) {
          job = current;
          break;
        }
        if (look >= 2) {
          // Still changing after two more reads: fail closed rather than chase it.
          logger.warn('Cron condition kept changing while it was checked — this fire is dropped', { name: job.name });
          this.recordConditionStop(current, now, {
            kind: 'error',
            reason: 'the condition kept changing while it was checked',
          });
          return;
        }
        // The condition was edited while a gate ran: the fire answers to the one the job has now.
        const verdict = await this.checkCondition(current, now);
        if (verdict.kind !== 'fire') {
          this.recordConditionStop(current, now, verdict);
          return;
        }
        vars = verdict.vars;
        checked = current.condition;
      }
    }
    await this.executeJob(job, now, undefined, vars);
  }

  /** Never throws: a reader that throws is a read that failed. */
  private async readVariables(names: readonly string[], at: Date): Promise<CronVariablesRead> {
    try {
      return await (this.deps.readVariables ?? readCronVariables)(names, at);
    } catch (error: any) {
      return { ok: false, reason: `could not read values: ${error?.message ?? error}` };
    }
  }

  /**
   * The job's condition, checked with the values it names — only those: a value only the prompt needs cannot turn
   * a false condition into a failed read. The prompt then reuses what the condition read (fillPrompt).
   */
  private async checkCondition(job: CronJob, now: Date): Promise<ConditionVerdict> {
    const compiled = compileCronCondition(job.condition);
    if (!compiled.ok) return { kind: 'error', reason: compiled.error };
    const read = await this.readVariables(compiled.condition.variables, now);
    if (!read.ok) return { kind: 'error', reason: read.reason };
    let pass: boolean;
    try {
      pass = evaluateCronExpr(compiled.condition.node, read.vars) === true;
    } catch (error: any) {
      return { kind: 'error', reason: error?.message ?? String(error) };
    }
    if (pass) return { kind: 'fire', vars: read.vars };
    const seen = compiled.condition.variables.length
      ? ` (${describeCronVariables(compiled.condition.variables, read.vars)})`
      : '';
    return { kind: 'skip', detail: `조건 미충족: ${compiled.condition.source}${seen}` };
  }

  /** A fire its condition stopped: the minute is handled (no re-fire), the last real fire stays as it was. */
  private recordConditionStop(job: CronJob, now: Date, verdict: Exclude<ConditionVerdict, { kind: 'fire' }>): void {
    try {
      this.deps.storage.markMinuteHandled(job.id, now);
    } catch {}
    if (verdict.kind === 'skip') {
      logger.info('Cron condition not met — fire skipped', {
        name: job.name,
        owner: job.owner,
        detail: verdict.detail,
      });
      this.recordExecution(job, 'skipped', 'condition', undefined, undefined, undefined, verdict.detail);
      return;
    }
    logger.warn(`Cron condition could not be checked — job not fired: ${verdict.reason}`, {
      name: job.name,
      owner: job.owner,
    });
    this.recordExecution(job, 'failed', 'condition', undefined, `condition: ${verdict.reason}`);
  }

  /**
   * The job with its prompt values (`${ MAX(5, claude.subscriptions) }`) written in. `vars` — values this fire
   * already read (its condition's): they are kept, so the prompt says what the condition saw; only the names the
   * prompt adds are read now. A prompt with no values is the job as it is, and reads nothing.
   */
  private async fillPrompt(job: CronJob, now: Date, vars?: Record<string, number>): Promise<FilledPrompt> {
    const check = checkCronPromptValues(job.prompt);
    if (!check.ok) return { ok: false, reason: check.error };
    if (check.count === 0) return { ok: true, job, vars };
    const values: Record<string, number> = { ...vars };
    const missing = check.variables.filter((name) => !(name in values));
    if (missing.length > 0) {
      const read = await this.readVariables(missing, now);
      if (!read.ok) return { ok: false, reason: read.reason };
      for (const [name, value] of Object.entries(read.vars)) if (!(name in values)) values[name] = value;
    }
    return this.renderPrompt(job, values);
  }

  /** The prompt written in from `values` alone — no read. A name they lack fails. */
  private renderPrompt(job: CronJob, values: Record<string, number>): FilledPrompt {
    try {
      return { ok: true, job: { ...job, prompt: renderCronPrompt(job.prompt, values) }, vars: values };
    } catch (error: any) {
      return { ok: false, reason: error?.message ?? String(error) };
    }
  }

  /**
   * A queued fire at its drain: the job as it is now, held to what its fire decided. A scheduled fire whose job got
   * a new condition while it waited answers to that one, with the values its fire read; the prompt is written in
   * from them too. Synchronous on purpose — see {@link QueuedFire}.
   */
  /**
   * A condition decided on values already read — no read. Null when it holds; otherwise why the fire stops. A name
   * the values lack means the condition changed after they were read (`when` says when).
   */
  private conditionStopFrom(condition: string, vars: Record<string, number>, when: string): QueuedStop | null {
    const compiled = compileCronCondition(condition);
    if (!compiled.ok) return { status: 'failed', error: `condition: ${compiled.error}` };
    let pass: boolean;
    try {
      pass = evaluateCronExpr(compiled.condition.node, vars) === true;
    } catch (error: any) {
      return { status: 'failed', error: `condition: ${error?.message ?? error} (changed ${when})` };
    }
    if (pass) return null;
    const seen = compiled.condition.variables.length
      ? ` (${describeCronVariables(compiled.condition.variables, vars)})`
      : '';
    return { status: 'skipped', detail: `조건 미충족: ${compiled.condition.source}${seen}` };
  }

  private readyQueuedFire(entry: QueuedFire, job: CronJob): { ok: true; job: CronJob } | ({ ok: false } & QueuedStop) {
    const vars = entry.vars ?? {};
    if (entry.pressedBy === undefined && job.condition !== undefined && job.condition !== entry.job.condition) {
      const stop = this.conditionStopFrom(job.condition, vars, 'while queued');
      if (stop) return { ok: false, ...stop };
    }
    const check = checkCronPromptValues(job.prompt);
    if (!check.ok) return { ok: false, status: 'failed', error: `prompt values: ${check.error}` };
    if (check.count === 0) return { ok: true, job };
    const filled = this.renderPrompt(job, vars);
    if (!filled.ok) {
      return { ok: false, status: 'failed', error: `prompt values: ${filled.reason} (not read when the fire was due)` };
    }
    return { ok: true, job: filled.job };
  }

  /** A fire its precheck stopped: the minute is handled (no re-fire), the last real fire stays as it was. */
  private recordPrecheckStop(job: CronJob, now: Date, outcome: Exclude<CronPrecheckOutcome, { kind: 'fire' }>): void {
    try {
      this.deps.storage.markMinuteHandled(job.id, now);
    } catch {}
    if (outcome.kind === 'skip') {
      logger.debug('Cron precheck found no work — fire skipped', { name: job.name, owner: job.owner });
      this.recordExecution(job, 'skipped', 'precheck');
      return;
    }
    logger.warn(`Cron precheck failed — job not fired: ${outcome.reason}`, { name: job.name, owner: job.owner });
    this.recordExecution(job, 'failed', 'precheck', undefined, `precheck: ${outcome.reason}`);
  }

  /** Resolves once every fire launched by a tick so far has finished its turn. */
  async settled(): Promise<void> {
    while (this.runs.size > 0) await Promise.allSettled([...this.runs]);
  }

  private recordTickFailure(job: CronJob, now: Date, error: any): void {
    logger.error('Cron job execution failed', {
      name: job.name,
      error: error?.message,
    });
    // Mark as run to prevent retry storm
    try {
      this.deps.storage.updateLastRun(job.id, now);
    } catch {}
    this.recordExecution(job, 'failed', 'idle_inject', undefined, error?.message);
  }

  /**
   * First minute in [fromMinute, toMinute] at which the job is due, existed,
   * and has not already run (scheduled or run-now), or null.
   * Trace: S4, Section 3a — lastRunMinute dedup
   */
  private findDueMinute(job: CronJob, fromMinute: number, toMinute: number): number | null {
    // Catch-up never reaches before the job, or its current schedule, existed.
    const createdMinute = [job.createdAt, job.scheduleChangedAt]
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.slice(0, 16))
      .reduce((a, b) => (b > a ? b : a), '');
    for (let m = fromMinute; m <= toMinute; m++) {
      const key = minuteKey(m);
      if (key < createdMinute) continue;
      if (job.lastRunMinute && job.lastRunMinute >= key) continue;
      if (matchesCronExpression(job.expression, new Date(m * MINUTE_MS))) return m;
    }
    return null;
  }

  /**
   * Execute a single cron job: check session state and inject or queue.
   * Fastlane mode always creates a new thread regardless of session state.
   * Target determines delivery: channel (default), thread (reply), or dm.
   */
  private async executeJob(
    job: CronJob,
    now: Date,
    triggeredBy?: string,
    vars?: Record<string, number>,
  ): Promise<{ ok: boolean; detail: string; reason?: string }> {
    // Its project first: a job that may not work there now does nothing at all.
    const stopped = projectStopOf(job);
    if (stopped) {
      logger.info('A project’s cron job did not run', { name: job.name, owner: job.owner, stopped });
      if (triggeredBy === undefined) {
        try {
          this.deps.storage.markMinuteHandled(job.id, now);
        } catch {}
      }
      this.recordExecution(job, 'skipped', 'condition', undefined, undefined, triggeredBy, stopped);
      return { ok: false, detail: 'skipped', reason: stopped };
    }
    // Prompt values first: a value that cannot be computed stops the fire before anything is posted or queued.
    // A prompt with none (every job written before them) takes no await here, as before.
    const values = checkCronPromptValues(job.prompt);
    const sync = values.ok && values.count === 0;
    const filled: FilledPrompt = sync ? { ok: true, job, vars } : await this.fillPrompt(job, now, vars);
    if (filled.ok && !sync) {
      // The read can take seconds: a delete, or a fire by hand that took this minute, may have landed meanwhile.
      let current: CronJob | undefined | null = null;
      try {
        current = this.deps.storage.getAll().find((j) => j.id === job.id);
      } catch {}
      if (current === undefined) {
        logger.info('Cron job deleted while its prompt values were read — not fired', { name: job.name });
        return { ok: false, detail: 'deleted', reason: 'the job was deleted while its prompt values were read' };
      }
      if (triggeredBy === undefined && current && current.lastRunMinute !== job.lastRunMinute) {
        logger.info('Cron job fired while its prompt values were read — this fire is dropped', { name: job.name });
        return { ok: true, detail: 'dropped' };
      }
      if (
        triggeredBy === undefined &&
        current &&
        current.condition !== job.condition &&
        current.condition !== undefined
      ) {
        // A condition added or edited while the values were read: it decides, on the values this fire holds.
        const stop = this.conditionStopFrom(current.condition, filled.vars ?? {}, 'while the prompt values were read');
        if (stop) {
          this.recordConditionStop(
            current,
            now,
            stop.status === 'skipped'
              ? { kind: 'skip', detail: stop.detail }
              : { kind: 'error', reason: stop.error.replace(/^condition: /, '') },
          );
          return { ok: true, detail: 'condition' };
        }
      }
    }
    if (!filled.ok) {
      const reason = `prompt values: ${filled.reason}`;
      logger.warn(`Cron prompt values could not be filled — job not fired: ${filled.reason}`, {
        name: job.name,
        owner: job.owner,
      });
      // A scheduled fire handled its minute (no re-fire); a manual run leaves the schedule alone.
      if (triggeredBy === undefined) {
        try {
          this.deps.storage.markMinuteHandled(job.id, now);
        } catch {}
      }
      this.recordExecution(job, 'failed', 'condition', undefined, reason, triggeredBy);
      return { ok: false, detail: 'condition', reason };
    }
    job = filled.job;
    const firedWith = filled.vars;
    const target = job.target || 'channel';

    // DM target: send directly to user, no session interaction
    if (target === 'dm') {
      return { ok: await this.executeWithDm(job, now, triggeredBy), detail: 'dm' };
    }

    // Thread target: post reply in existing thread, no session interaction
    if (target === 'thread') {
      return { ok: await this.executeWithThreadReply(job, now, triggeredBy), detail: 'thread_reply' };
    }

    // Channel target (default): original behavior
    // Fastlane: always new thread, skip session lookup
    if (job.mode === 'fastlane') {
      return { ok: await this.executeWithNewThread(job, now, triggeredBy), detail: 'new_thread' };
    }

    const session = this.findSession(job);

    if (!session) {
      // Scenario 6: No session → create new thread. When only {@link keptOut} left it none, the run says so.
      const keptOutOfTask = job.editedByOther && this.findSession({ ...job, editedByOther: undefined });
      const why = keptOutOfTask ? KEPT_OUT_DETAIL : undefined;
      return { ok: await this.executeWithNewThread(job, now, triggeredBy, why), detail: 'new_thread' };
    }
    const idle = session.activityState === 'idle' || session.activityState === 'waiting';
    const line = this.lineOf(buildWorkSessionKey(session.channelId, session.threadTs));
    if (idle && line.length === 0) {
      // Scenario 4: Idle → inject immediately. #1292 — so does a session waiting on its user's answer: it runs no
      // turn, and a job queued behind it used to wait for that answer (a self-poll cron never ran). The injected
      // turn is a host turn: the open question stays open (only the user's own word answers it). Not ahead of a fire
      // that waits for the card (its slot is held, or an auto-retry comes first).
      try {
        await this.injectMessage(job, session, now, triggeredBy);
        return { ok: true, detail: 'idle_inject' };
      } catch (error) {
        if (!(error instanceof HostTurnNotTakenError)) throw error; // else a turn holds the thread's slot: it queues
      }
    }
    // Scenario 5: Busy (a turn is running, or others wait) → queue and wait for it to end (idle or waiting)
    this.enqueueForIdle(job, session, now, triggeredBy, firedWith);
    return { ok: true, detail: 'busy_queue' };
  }

  /**
   * The job's own awake session, or undefined (→ a new thread). A job that names
   * a thread owns the session in that thread; a job with no thread owns the
   * sessions its earlier fires opened (stamped `cronJob`), the most recently
   * active first. Never another of the owner's sessions in the channel: a job
   * with no thread used to land in whichever one the registry listed first, so
   * a daily job ran inside an unrelated old session and the dashboard linked
   * the run to that session's card. Nor a project's task when the job is not its owner's words ({@link keptOut}).
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 4, Section 3b
   */
  private findSession(job: CronJob): ConversationSession | undefined {
    let own: ConversationSession | undefined;
    for (const [, session] of this.deps.sessionRegistry.getAllSessions()) {
      if (!isOwn(job, session)) continue;
      if (job.threadTs) return session;
      if (!own || activityMs(session) > activityMs(own)) own = session;
    }
    return own;
  }

  /**
   * Inject a synthetic message into an idle session.
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 4, Section 3c
   * Pattern: src/slack-handler.ts:745-762 (autoResumeSession)
   */
  private async injectMessage(
    job: CronJob,
    session: ConversationSession,
    now: Date,
    triggeredBy?: string,
  ): Promise<void> {
    const syntheticEvent: SyntheticMessageEvent = {
      user: job.owner,
      channel: session.channelId,
      thread_ts: session.threadTs,
      ts: `${Date.now() / 1000}`,
      text: cronText(job),
      synthetic: true,
      skipDispatch: true,
      modelOverride: resolveModelOverride(job.modelConfig, job.owner),
      effortOverride: resolveEffortOverride(job.modelConfig, job.owner),
      cron: cronOrigin(job),
      routeContext: cronRoute(job),
    };

    logger.info('Injecting cron message', {
      name: job.name,
      sessionKey: `${session.channelId}-${session.threadTs}`,
    });

    await this.deps.messageInjector(syntheticEvent);
    this.deps.storage.updateLastRun(job.id, now);
    this.recordExecution(
      job,
      'success',
      'idle_inject',
      `${session.channelId}-${session.threadTs}`,
      undefined,
      triggeredBy,
    );
  }

  /**
   * Queue a cron job for later execution when session becomes idle.
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 5, Section 3a
   */
  private enqueueForIdle(
    job: CronJob,
    session: ConversationSession,
    now: Date,
    triggeredBy?: string,
    vars?: Record<string, number>,
  ): void {
    const sessionKey = buildWorkSessionKey(session.channelId, session.threadTs);
    const queue = this.lineOf(sessionKey);
    const waiting = queue.find((fire) => fire.job.id === job.id && fire.pressedBy === undefined);
    if (waiting && triggeredBy === undefined) {
      // One scheduled fire of a job waits, with the latest values: not one for each minute of a long turn.
      Object.assign(waiting, { job, vars });
      this.deps.storage.updateLastRun(job.id, now);
      return;
    }
    const isFirstInQueue = queue.length === 0;
    queue.push({
      job,
      card: session,
      ...(vars ? { vars } : {}),
      ...(triggeredBy !== undefined ? { pressedBy: triggeredBy } : {}),
    });
    this.pendingCronQueue.set(sessionKey, queue);

    logger.info('Queued cron for idle', {
      name: job.name,
      sessionKey,
      queueSize: queue.length,
    });

    // Only register onIdle callback for the FIRST job in queue.
    // Subsequent jobs piggyback on the existing callback.
    // drainQueue() pops one and re-registers if more remain.
    if (isFirstInQueue) {
      if (session.activityState === 'working') {
        this.deps.sessionRegistry.registerOnIdle(sessionKey, () => {
          this.drainQueue(sessionKey, new Date());
        });
      } else this.lookAgain(sessionKey); // idle already, only its slot is held: no switch to idle will come
    }

    // Mark as run to prevent re-queueing next tick
    this.deps.storage.updateLastRun(job.id, now);
    this.recordExecution(job, 'queued', 'busy_queue', sessionKey, undefined, triggeredBy);
  }

  /**
   * Drain one job from the pending queue for a session.
   * If more remain, re-register for next idle.
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 5, Section 3d
   */
  private drainQueue(sessionKey: string, now: Date): void {
    const queue = this.lineOf(sessionKey);
    if (queue.length === 0) return;
    // The switch to idle comes from inside the turn that ends: it still holds the thread's slot, and a host turn sent
    // now is dropped there. Nor is a card free whose error auto-retry is armed: that is its next turn. From here to the
    // injection nothing is awaited.
    const card = this.deps.sessionRegistry.getSessionByKey(sessionKey);
    if (
      card?.pendingRetryAt !== undefined ||
      (card && this.deps.isHostTurnFree?.(card.channelId, card.threadTs) === false)
    ) {
      this.lookAgain(sessionKey);
      return;
    }

    // The job as it is now: one deleted while its fire waited does not run (the next queued one does), and an
    // edited one runs as edited. A storage that cannot be read keeps the queued copy — a read error drops nothing.
    let job: CronJob | undefined;
    let entry: QueuedFire | undefined;
    while (!job && queue.length > 0) {
      entry = queue.shift()!;
      job = this.currentJob(entry.job);
      if (!job)
        logger.info('Queued cron dropped — the job was deleted while it waited', { name: entry.job.name, sessionKey });
    }
    if (!job || !entry) {
      this.pendingCronQueue.delete(sessionKey);
      return;
    }
    logger.info('Draining queued cron on idle', { name: job.name, sessionKey, remaining: queue.length });

    // The session this fire was queued behind — the one its history row links
    // to. Re-searching the channel here used to hand the fire to whichever of
    // the owner's sessions came first, not the one that just went idle.
    const session = this.deps.sessionRegistry.getSessionByKey(sessionKey);
    if (!session || !isAwake(session)) {
      // Every fire still queued here waited for this same session: none of
      // them can run, and with no idle hook left they would sit forever.
      logger.warn('Session gone before drain, dropping its queued fires', {
        names: [job.name, ...queue.map((queued) => queued.job.name)],
        sessionKey,
      });
      this.pendingCronQueue.delete(sessionKey);
      return;
    }

    // Whose words it carries by now, its condition (when it changed while waiting) and its prompt values, from what
    // its fire read — no await.
    const stopped = projectStopOf(job) ?? (keptOut(job, session) ? KEPT_OUT_DETAIL : undefined);
    const ready = stopped
      ? ({ ok: false, status: 'skipped', detail: stopped } as const)
      : this.readyQueuedFire(entry, job);
    if (!ready.ok) {
      const stop = ready.status === 'skipped' ? ready.detail : ready.error;
      logger.warn(`Queued cron not run: ${stop}`, { name: job.name, sessionKey });
      if (ready.status === 'skipped') {
        this.recordExecution(job, 'skipped', 'condition', sessionKey, undefined, entry.pressedBy, ready.detail);
      } else {
        this.recordExecution(job, 'failed', 'condition', sessionKey, ready.error, entry.pressedBy);
      }
      // Nothing started, so the session stays idle and no idle hook would come: the next queued fire goes now.
      this.drainQueue(sessionKey, now);
      return;
    }
    const fired = ready.job;
    if ((fired.target || 'channel') !== 'channel' || fired.mode === 'fastlane' || !isOwn(fired, session)) {
      // Pointed elsewhere while it waited: it goes where the job goes now, its new words never to the old thread.
      this.launch(fired, now, () => this.executeJob(fired, now, entry.pressedBy, entry.vars));
      this.drainQueue(sessionKey, now);
      return;
    }

    // Fire-and-forget injection
    const syntheticEvent: SyntheticMessageEvent = {
      user: fired.owner,
      channel: session.channelId,
      thread_ts: session.threadTs,
      ts: `${Date.now() / 1000}`,
      text: cronText(fired),
      synthetic: true,
      skipDispatch: true,
      modelOverride: resolveModelOverride(fired.modelConfig, fired.owner),
      effortOverride: resolveEffortOverride(fired.modelConfig, fired.owner),
      cron: cronOrigin(fired),
      routeContext: cronRoute(fired),
    };

    this.deps.messageInjector(syntheticEvent).catch((err: any) => {
      if (err instanceof HostTurnNotTakenError) {
        // A person's message took the slot at the last moment: the fire goes back to the head of its line.
        this.pendingCronQueue.set(sessionKey, [entry, ...(this.pendingCronQueue.get(sessionKey) ?? [])]);
        this.lookAgain(sessionKey);
        return;
      }
      logger.error('Drain inject failed', { name: fired.name, error: err?.message });
    });

    // If more jobs remain, re-register for next idle cycle
    if (queue.length > 0) {
      this.deps.sessionRegistry.registerOnIdle(sessionKey, () => {
        this.drainQueue(sessionKey, new Date());
      });
      this.lookAgain(sessionKey); // the fire may start no turn (a person's own line of tasks takes it): no idle then
    } else {
      this.pendingCronQueue.delete(sessionKey);
    }
  }

  /** The line of the card of this key, the stored one; what waited for a card that is gone from there is dropped. */
  private lineOf(sessionKey: string): QueuedFire[] {
    const all = this.pendingCronQueue.get(sessionKey) ?? [];
    const card = this.deps.sessionRegistry.getSessionByKey(sessionKey);
    const line = all.filter((fire) => fire.card === card);
    if (line.length === all.length) return all;
    const names = all.filter((fire) => fire.card !== card).map((fire) => fire.job.name);
    logger.warn('Session gone before drain, dropping its queued fires', { names, sessionKey });
    if (line.length > 0) this.pendingCronQueue.set(sessionKey, line);
    else this.pendingCronQueue.delete(sessionKey);
    return line;
  }

  private lookAgain(sessionKey: string): void {
    if (this.stopped || this.slotLooks.has(sessionKey)) return;
    const look = setTimeout(() => {
      this.slotLooks.delete(sessionKey);
      this.drainQueue(sessionKey, new Date());
    }, SLOT_LOOK_MS);
    look.unref?.();
    this.slotLooks.set(sessionKey, look);
  }

  /** The stored job a queued fire belongs to, as it is now; undefined when it was deleted. */
  private currentJob(queued: CronJob): CronJob | undefined {
    try {
      return this.deps.storage.getAll().find((j) => j.id === queued.id);
    } catch (error: any) {
      logger.warn('Cron storage unreadable at drain — running the queued copy', {
        name: queued.name,
        error: error?.message,
      });
      return queued;
    }
  }

  /**
   * Create a new bot-initiated thread and inject the cron message.
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 6, Section 3b-3c
   */
  private async executeWithNewThread(job: CronJob, now: Date, triggeredBy?: string, detail?: string): Promise<boolean> {
    logger.info('No session found, creating new thread', { name: job.name, channel: job.channel });

    let openedTs: string | undefined;
    try {
      const rootTs = await this.injectInNewThread(job, `[cron:${job.name}] Scheduled task`, cronText(job), (ts) => {
        openedTs = ts;
      });
      if (!rootTs) {
        logger.warn('Failed to create thread (no ts returned)', { name: job.name });
        this.recordExecution(job, 'failed', 'new_thread', undefined, 'thread creation returned no ts', triggeredBy);
        return false;
      }

      this.deps.storage.updateLastRun(job.id, now);
      // The session this fire opened, in the same shape idle_inject records —
      // the dashboard's run history links the run to it (SSOT 2026-10-23 T5).
      this.recordExecution(job, 'success', 'new_thread', `${job.channel}-${rootTs}`, undefined, triggeredBy, detail);
      return true;
    } catch (error: any) {
      logger.error('New thread creation failed', { name: job.name, error: error?.message });
      // When the thread was opened, the failure belongs to that session too —
      // the dashboard must not read its card as a separate, successful run.
      this.recordExecution(
        job,
        'failed',
        'new_thread',
        openedTs ? `${job.channel}-${openedTs}` : undefined,
        error?.message,
        triggeredBy,
      );
      return false;
    }
  }

  /**
   * Open a bot thread in `job.channel` with `rootText` and inject `text` into
   * it as `job.owner`, on the job's model. The fire names and files the session
   * it opens (SSOT 2026-10-23 T1). `onOpened` is told the root ts as soon as the
   * thread exists, before the turn runs. Resolves with the root ts once the
   * injected turn ends, or undefined when Slack returned no ts (nothing
   * injected). Throws what the thread creator or the injector throws.
   */
  private async injectInNewThread(
    job: CronJob,
    rootText: string,
    text: string,
    onOpened?: (rootTs: string) => void,
  ): Promise<string | undefined> {
    const rootTs = await this.deps.threadCreator(job.channel, rootText);
    if (!rootTs) return undefined;
    onOpened?.(rootTs);

    const syntheticEvent: SyntheticMessageEvent = {
      user: job.owner,
      channel: job.channel,
      thread_ts: rootTs,
      ts: `${Date.now() / 1000}`,
      text,
      synthetic: true,
      skipDispatch: true,
      modelOverride: resolveModelOverride(job.modelConfig, job.owner),
      effortOverride: resolveEffortOverride(job.modelConfig, job.owner),
      cron: cronOrigin(job),
      ...(job.projectId ? { projectId: job.projectId } : {}),
      routeContext: cronRoute(job),
    };

    await this.deps.messageInjector(syntheticEvent);
    return rootTs;
  }

  /**
   * Send cron result as a DM to the job owner.
   */
  private async executeWithDm(job: CronJob, now: Date, triggeredBy?: string): Promise<boolean> {
    if (!this.deps.dmSender) {
      logger.warn('DM sender not configured, falling back to new thread', { name: job.name });
      return this.executeWithNewThread(job, now, triggeredBy);
    }

    try {
      const text = cronText(job);
      await this.deps.dmSender(job.owner, text);
      this.deps.storage.updateLastRun(job.id, now);
      this.recordExecution(job, 'success', 'dm', undefined, undefined, triggeredBy);
      logger.info('Cron DM sent', { name: job.name, owner: job.owner });
      return true;
    } catch (error: any) {
      logger.error('Cron DM failed', { name: job.name, error: error?.message });
      this.recordExecution(job, 'failed', 'dm', undefined, error?.message, triggeredBy);
      return false;
    }
  }

  /**
   * Post cron result as a reply in an existing thread.
   */
  private async executeWithThreadReply(job: CronJob, now: Date, triggeredBy?: string): Promise<boolean> {
    if (!job.threadTs) {
      logger.error('Thread target requires threadTs — cannot deliver', { name: job.name });
      this.deps.storage.updateLastRun(job.id, now);
      this.recordExecution(
        job,
        'failed',
        'thread_reply',
        undefined,
        'threadTs required for thread target',
        triggeredBy,
      );
      return false;
    }
    if (!this.deps.threadReplier) {
      logger.warn('Thread replier not configured, falling back to new thread', { name: job.name });
      return this.executeWithNewThread(job, now, triggeredBy);
    }

    try {
      const text = cronText(job);
      await this.deps.threadReplier(job.channel, job.threadTs, text);
      this.deps.storage.updateLastRun(job.id, now);
      this.recordExecution(job, 'success', 'thread_reply', undefined, undefined, triggeredBy);
      logger.info('Cron thread reply sent', { name: job.name, channel: job.channel, threadTs: job.threadTs });
      return true;
    } catch (error: any) {
      logger.error('Cron thread reply failed', { name: job.name, error: error?.message });
      this.recordExecution(job, 'failed', 'thread_reply', undefined, error?.message, triggeredBy);
      return false;
    }
  }

  /**
   * Clear pending queue for a session (cleanup on session removal).
   * Trace: docs/archive/features/cron-scheduler/trace.md, Scenario 5, Section 5
   */
  clearPendingQueue(sessionKey: string): void {
    this.pendingCronQueue.delete(sessionKey);
  }

  /** Get pending queue size for a session (testing). */
  getPendingQueueSize(sessionKey: string): number {
    return this.pendingCronQueue.get(sessionKey)?.length || 0;
  }

  /**
   * Record an execution in history. Fire-and-forget — never blocks scheduling.
   * Trace: docs/current/plans/cron-execution-history/spec.md
   */
  private recordExecution(
    job: CronJob,
    status: CronExecutionRecord['status'],
    executionPath: CronExecutionRecord['executionPath'],
    sessionKey?: string,
    error?: string,
    triggeredBy?: string,
    detail?: string,
  ): void {
    try {
      this.deps.storage.addExecution({
        jobId: job.id,
        jobName: job.name,
        status,
        executionPath,
        sessionKey,
        error,
        ...(detail ? { detail } : {}),
        // Only recorded for a non-owner fire — an owner firing their own job is
        // the default and needs no attribution noise.
        triggeredBy: triggeredBy && triggeredBy !== job.owner ? triggeredBy : undefined,
        // A fire with a presser is a fire by hand (runJobNow always passes one); a scheduled fire has none.
        ...(triggeredBy !== undefined ? { manual: true as const } : {}),
      });
    } catch (err: any) {
      logger.warn('Failed to record execution history', { name: job.name, error: err?.message });
    }
  }
}

// --- Active-instance registry ---------------------------------------------
// The scheduler is constructed deep in src/index.ts bootstrap; the cron card's
// ▶ run-now button (src/slack/actions/cron-action-handler.ts) needs to reach
// it without threading a new dependency through the whole action-handler
// context chain. Same singleton pattern as userSettingsStore/getTokenManager.

let activeCronScheduler: CronScheduler | null = null;

export function setActiveCronScheduler(scheduler: CronScheduler | null): void {
  activeCronScheduler = scheduler;
}

export function getActiveCronScheduler(): CronScheduler | null {
  return activeCronScheduler;
}
