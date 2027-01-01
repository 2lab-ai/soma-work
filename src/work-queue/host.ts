/**
 * The host side of the work queue (.prd/36, .prd/37 §4).
 *
 * The MCP servers line threads up in the ledger file and hand the lane on when an entry ends (`somalib/work-queue`).
 * What only the host can do lives here:
 *
 * - **Wake** — an entry that was promoted to `running` and whose thread has not been told (`notifiedAt` unset) gets
 *   one host turn in its thread (`deliver`: the settled delivery the PR watch and RUN_ENV_SKILL use). Stamped once
 *   the wake went in; a thread that cannot take it (gone, asleep) gives its turn to the next entry.
 * - **Sweep** — a running entry whose thread stopped working on it is given back: not working, no environment hand-off
 *   running, and idle for {@link WORK_QUEUE_IDLE_GRACE_MS} (waiting on a person: {@link WORK_QUEUE_ASKING_GRACE_MS})
 *   since it last changed or was woken, or working longer than {@link WORK_QUEUE_WORKING_MAX_MS} (a crash left it so).
 *   Its thread gets one `⏹` line. A waiting entry whose thread is gone leaves the line. A model that forgets
 *   `queue_done` never blocks a lane. A session stopped on a model error — waiting for its own retry, or with its
 *   retries spent — cannot say so: the host is the one left alive. It stamps the error on the running entry
 *   (`holderError`, the lane thread shows it), and a turn it gives back — idle, stuck, gone, or by an admin — keeps the
 *   error in its record (`detail`) and its `⏹` line.
 * - **Read** — where a thread stands (`statusFor`), whether it waits on the host (`awaitsHost`: the board, the goal
 *   loop and the follow-up question read it), and `whenFree` (an environment hand-off ends when the environment
 *   user's thread holds no entry, .prd/36 D9). Every read re-reads the file when it changed — a turn that just
 *   entered the queue must read as waiting at the very moment it ends.
 * - **Manage** (.prd/36 v2 D13) — an admin takes a waiting entry out of line, lets one go first, or gives a running
 *   turn back (its thread hears `⏹`, the next entry is woken) — the same transitions the tools and the sweep use.
 */

import { redactErrorText } from '@soma/common/logger';
import type { WorkQueueEntry, WorkQueueHolder, WorkQueueHolderError, WorkQueueLedger } from 'somalib/work-queue/ledger';
import {
  emptyLedger,
  endEntry,
  entriesOfHolder,
  forgetQueue,
  markNotified,
  putFirst,
  queuePosition,
  queueViews,
  releaseByHost,
  sameHolder,
  setHolderError,
} from 'somalib/work-queue/ledger';
import type { LineQueueView, LineState } from 'somalib/work-queue/line';
import type { WorkQueueStore } from 'somalib/work-queue/store';
import { Logger } from '../logger';

/** A running entry whose thread stopped working this long (idle) is given back. */
export const WORK_QUEUE_IDLE_GRACE_MS = 5 * 60_000;
/** … this long, when the thread waits on a person's answer. */
export const WORK_QUEUE_ASKING_GRACE_MS = 10 * 60_000;
/** A turn working longer than this reads as stuck (a crash left the session `working`). */
export const WORK_QUEUE_WORKING_MAX_MS = 6 * 60 * 60_000;
/** How often the host looks at the file (it re-reads only when it changed). */
export const WORK_QUEUE_TICK_MS = 3_000;
/** How often the host sweeps. */
export const WORK_QUEUE_SWEEP_MS = 15_000;
/** How often the lane threads are looked at again when the ledger did not change (a refused Slack call retries). */
export const WORK_QUEUE_THREADS_RETRY_MS = 30_000;

/** What the host knows of a holder's session. */
export interface HolderProbe {
  /** The session is there, open and awake. */
  exists: boolean;
  activity?: 'working' | 'waiting' | 'idle';
  activityChangedAt?: number;
  /** A turn of it still holds its request: a cut turn does until it has ended, whatever `activity` reads. */
  turnRunning?: boolean;
  /** An environment hand-off this thread asked for is still running. */
  handoffActive?: boolean;
  /**
   * The model error the session is stopped on: its last turn's, with when its armed retry fires
   * ({@link holderErrorOf}).
   */
  lastError?: HolderLastError;
}

/** A model error a session waits on: the error as it kept it, and its automatic retry (the ledger's stamp, less `at`). */
export type HolderLastError = Omit<WorkQueueHolderError, 'at'>;

/** What {@link holderErrorOf} reads of a session (the persisted error auto-retry markers, the last turn's error). */
export interface RetryMarkers {
  sessionId?: string;
  state?: string;
  activityState?: string;
  pendingRetryAt?: number;
  pendingRetrySessionId?: string;
  pendingRetryDetail?: { attempt?: number; maxAttempts?: number; reason?: string };
  /** The error the last turn ended on, kept until a turn completes — also once no retry is armed (its budget ran out). */
  lastTurnError?: { text?: string; at?: number };
}

function positive(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The text of a stored error (a probe's, a stamp's, a session's) when it is a non-empty string; else nothing. */
function errorText(value: { text?: unknown } | null | undefined): string | undefined {
  const text = value && typeof value === 'object' ? value.text : undefined;
  return typeof text === 'string' && text.trim() ? text : undefined;
}

/**
 * A stored error's text (a stamp on the ledger), secrets masked — a ledger written before the probe masked its errors
 * may hold one raw. Masking twice changes nothing.
 */
function storedErrorText(value: { text?: unknown } | null | undefined): string | undefined {
  const text = errorText(value);
  return text ? redactErrorText(text) : undefined;
}

/**
 * The error a session is stopped on: always the error its last turn ended on (`lastTurnError` — the latest one; a
 * person's turn that ran during a retry's wait and failed again replaced it, while the older retry stays armed),
 * secrets masked (already at creation; again here for one kept before that — the ledger keeps what this returns).
 * Nothing while a turn works (a turn that runs is not stopped), while the session sleeps, or when no turn has ended on
 * an error since the last one completed (`lastTurnError` unset — an armed retry then is one a later turn already
 * outran). From its error auto-retry, when armed for this very run, only when it fires and which attempt it is: a
 * retry still ahead (`pendingRetryAt` finite, after `now`), marked by the current run (`pendingRetrySessionId ===
 * sessionId`), with a reason — the same rule the board's auto-resume badge reads (`deriveAutoResume`); a marker left by
 * an earlier run, a retry that is past, or one with no reason adds nothing.
 */
export function holderErrorOf(s: RetryMarkers | undefined, now: number = Date.now()): HolderLastError | undefined {
  if (!s || s.state === 'SLEEPING' || s.activityState === 'working') return undefined;
  const text = storedErrorText(s.lastTurnError)?.trim();
  if (!text) return undefined;
  return { text, ...armedRetryOf(s, now) };
}

/** When an error auto-retry armed for this run fires and which attempt it is; nothing for one that is not live. */
function armedRetryOf(s: RetryMarkers, now: number): Omit<HolderLastError, 'text'> | undefined {
  const retryAt = Number(s.pendingRetryAt);
  if (!Number.isFinite(retryAt) || retryAt <= now) return undefined;
  if (s.pendingRetrySessionId === undefined || s.pendingRetrySessionId !== s.sessionId) return undefined;
  const detail = s.pendingRetryDetail;
  const reason = typeof detail?.reason === 'string' ? detail.reason.trim() : '';
  if (!reason) return undefined;
  const attempt = positive(detail?.attempt);
  const maxAttempts = positive(detail?.maxAttempts);
  return {
    retryAt,
    ...(attempt !== undefined ? { attempt } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
  };
}

/** A model error longer than this is cut where it is shown. */
const ERROR_SHOWN_MAX = 300;

/**
 * A model error as Slack shows it: secrets masked first (`redactErrorText`, the stream executor's masking — a ledger
 * written before the probe masked its errors may hold one raw, and these lines go to a team channel), then one line
 * (whitespace collapsed), at most {@link ERROR_SHOWN_MAX} chars, `& < >` escaped, in a code span — every other
 * character as the error had it, so its codes and names read as they were (`plain()` would drop `_ * < > |`). A
 * backtick, which would end the span, becomes `'`.
 */
export function errorSpan(text: string): string {
  const line = redactErrorText(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  const cut = chars.length > ERROR_SHOWN_MAX ? `${chars.slice(0, ERROR_SHOWN_MAX).join('')}…` : line;
  const safe = cut.replace(/`/g, "'").replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `\`${safe}\``;
}

export type WakeOutcome = 'injected' | 'expired' | 'gone';

export interface WorkQueueHostDeps {
  store: Pick<WorkQueueStore, 'read' | 'mutate' | 'stamp'>;
  probe: (holder: WorkQueueHolder) => HolderProbe;
  /**
   * One host turn into the holder's thread once it is free; `done` says how it ended. `current` turns false once the
   * wake is no longer due (the entry ended, or was stamped) — the delivery then drops it.
   */
  deliver: (
    holder: WorkQueueHolder,
    text: string,
    done: (outcome: WakeOutcome) => void,
    current: () => boolean,
  ) => void;
  /** One line into the holder's thread (never throws to the caller). */
  post: (holder: WorkQueueHolder, text: string) => Promise<unknown>;
  /** The lanes `config.json#workQueues` pins: listed even while empty. */
  pinned?: () => readonly string[];
  /**
   * The lanes' channel threads (`lane-threads.ts`): handed the ledger whenever it changed, and again every
   * {@link WORK_QUEUE_THREADS_RETRY_MS} so a refused Slack call is tried again. Never blocks the host.
   */
  threads?: { sync(ledger: WorkQueueLedger): Promise<void> | void };
  now?: () => number;
}

/** Where a thread stands in the queues: its waiting entry first, else its running one. */
export interface WorkQueueThreadStatus {
  queue: string;
  entry: string;
  state: LineState;
  /** 0 = runs; n = n-th waiting. */
  position: number;
  keys: string[];
  /** When it entered the state it is in. */
  since: number;
  /** Its turn came, and the thread has not been told yet: that message is the next to come. */
  waking?: true;
}

export function wakeText(entry: WorkQueueEntry): string {
  return (
    `[work-queue] Your turn in ${entry.queue}: entry ${entry.id} (${entry.keys.join(', ')}) runs now. ` +
    'Do the work it was entered for now — re-check what changed while it waited — and call ' +
    `queue_done {"entry": "${entry.id}"} when the work ends (queue_cancel if it is no longer needed). ` +
    'This comes from the host, not the user.'
  );
}

const RELEASE_WHY: Record<string, string> = {
  'holder-idle': '세션이 일을 하지 않음',
  'holder-asking': '사람 답을 오래 기다림',
  'holder-stuck': '턴이 너무 오래 멈춰 있음',
  'wake-expired': '차례를 알리지 못함',
};

function releaseWhy(reason: string): string {
  if (reason.startsWith('admin:')) return '관리자가 차례를 끝냄';
  return RELEASE_WHY[reason] ?? reason;
}

/** The `⏹` line a released turn's thread hears — with the model error its session was stopped on, when there was one. */
export function releasedText(entry: Pick<WorkQueueEntry, 'queue' | 'id'>, reason: string, detail?: string): string {
  return (
    `⏹ 작업 큐 \`${entry.queue}\` 차례가 끝나 이 작업은 레인에서 빠졌습니다 (${entry.id} · ${releaseWhy(reason)}). ` +
    '이 레인이 필요한 일이 남았으면 큐에 다시 들어가세요.' +
    (typeof detail === 'string' && detail.trim() ? ` — 마지막 오류: ${errorSpan(detail)}` : '')
  );
}

/** A turn the host gives back: why, and the model error its session was stopped on (if any). */
type HostRelease = { id: string; reason: string; detail?: string };

/** A session that went (asleep, closed) says nothing more: the error last stamped on its turn is what stopped it. */
function goneRelease(e: WorkQueueEntry): HostRelease {
  const detail = storedErrorText(e.holderError);
  return { id: e.id, reason: 'holder-gone', ...(detail ? { detail } : {}) };
}

/** Something of the thread still works: a turn of it, or an environment hand-off it asked for. */
function atWork(probe: HolderProbe): boolean {
  return probe.exists && (probe.activity === 'working' || !!probe.turnRunning || !!probe.handoffActive);
}

/** What an admin does to an entry from the board or the settings page. */
export type ManageAction = 'cancel' | 'first' | 'release';
export type ManageResult = { ok: true } | { ok: false; code: 'UNKNOWN_ENTRY' | 'NOT_WAITING' | 'NOT_RUNNING' };
type ManageOutcome = { ok: true; entry: WorkQueueEntry; detail?: string } | Exclude<ManageResult, { ok: true }>;

export class WorkQueueHost {
  private readonly logger = new Logger('WorkQueueHost');
  private readonly now: () => number;
  private ledger: WorkQueueLedger = emptyLedger();
  private seenStamp: string | undefined | null = null;
  /** A restart is not idle time: no holder's idle clock starts before this host did. */
  private readonly startedAt: number;
  /** Entries whose wake is on its way (never sent twice). */
  private readonly waking = new Set<string>();
  /**
   * Threads that were stopped for good ({@link dropHolder}) and still work, by `channel\u0000threadTs`, and since when.
   * In memory: after a restart nothing of them runs, and what they held goes back after the idle grace.
   */
  private readonly stopped = new Map<string, number>();
  private readonly freeWaiters = new Map<string, Array<() => void>>();
  private lastSweep = 0;
  /** The ledger stamp the lane threads last saw (`null` = never) and when. */
  private threadsStamp: string | undefined | null = null;
  private threadsAt = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: WorkQueueHostDeps) {
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
  }

  start(intervalMs = WORK_QUEUE_TICK_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Re-read when the file changed, wake, sweep when due, settle `whenFree`. Never throws. */
  tick(): void {
    try {
      this.refresh();
      this.releaseStopped();
      this.wake();
      if (this.now() - this.lastSweep >= WORK_QUEUE_SWEEP_MS) this.sweep();
      this.settleFree();
    } catch (error) {
      this.logger.warn('Work queue tick failed', { error: (error as Error)?.message ?? String(error) });
    }
    this.syncThreads();
  }

  /** Hand the ledger to the lane threads when it changed or a retry is due. Never throws, never waits. */
  private syncThreads(): void {
    const threads = this.deps.threads;
    if (!threads) return;
    // Never before the ledger was read once: the empty ledger the host starts with is not "no entries" — handing it
    // over would close every open thread as 기록 없음.
    if (this.seenStamp === null) return;
    const now = this.now();
    if (this.seenStamp === this.threadsStamp && now - this.threadsAt < WORK_QUEUE_THREADS_RETRY_MS) return;
    this.threadsStamp = this.seenStamp;
    this.threadsAt = now;
    try {
      void Promise.resolve(threads.sync(this.ledger)).catch((error) =>
        this.logger.warn('Lane threads failed', { error: (error as Error)?.message ?? String(error) }),
      );
    } catch (error) {
      this.logger.warn('Lane threads failed', { error: (error as Error)?.message ?? String(error) });
    }
  }

  statusFor(channel: string | undefined, threadTs: string | undefined): WorkQueueThreadStatus | undefined {
    if (!channel || !threadTs) return undefined;
    this.refresh();
    const mine = this.ledger.entries.filter((e) => sameHolder({ channel, threadTs }, e.holder));
    const shown = mine.find((e) => e.state === 'waiting') ?? mine[0];
    if (!shown) return undefined;
    return {
      queue: shown.queue,
      entry: shown.id,
      state: shown.state,
      position: queuePosition(this.ledger, shown),
      keys: [...shown.keys],
      since: shown.state === 'running' ? (shown.grantedAt ?? shown.enteredAt) : shown.enteredAt,
      ...(mine.some((e) => e.state === 'running' && e.notifiedAt === undefined) ? { waking: true as const } : {}),
    };
  }

  /** The thread waits in a queue: the host wakes it — no goal judgement, no follow-up question. */
  awaitsHost(channel: string | undefined, threadTs: string | undefined): boolean {
    return this.statusFor(channel, threadTs)?.state === 'waiting';
  }

  /** Every lane as the board and the settings page draw it (pinned lanes first, even empty). */
  views(pinned: readonly string[] = this.deps.pinned?.() ?? []): LineQueueView[] {
    this.refresh();
    return queueViews(this.ledger, pinned);
  }

  /**
   * An admin's hand on a lane: `cancel` a waiting entry, let one go `first`, or `release` a running one (its thread is
   * told, the next entry is woken). The record names the admin (`admin:<id>`).
   */
  manage(id: string, action: ManageAction, by: string): ManageResult {
    const reason = `admin:${by}`;
    // The state is checked inside the change: another process (an MCP's queue_done) may promote the entry between a
    // read and the write — a waiting entry that became running is not cancelled as waiting (review 2026-11-26).
    const outcome = this.deps.store.mutate((ledger): { ledger: WorkQueueLedger; result: ManageOutcome } => {
      const entry = ledger.entries.find((e) => e.id === id);
      if (!entry) return { ledger, result: { ok: false, code: 'UNKNOWN_ENTRY' } };
      if (action === 'first') {
        const moved = putFirst(ledger, id);
        return { ledger: moved.ledger, result: moved.result.ok ? { ok: true, entry } : moved.result };
      }
      if (action === 'cancel' && entry.state !== 'waiting')
        return { ledger, result: { ok: false, code: 'NOT_WAITING' } };
      if (action === 'release' && entry.state !== 'running')
        return { ledger, result: { ok: false, code: 'NOT_RUNNING' } };
      // A running turn given back keeps the error its session is stopped on, as the host's own release does — read
      // from the session now (an admin may act before any sweep stamped it), else the stamp a sweep left.
      const detail =
        action === 'release'
          ? (storedErrorText(this.safeProbe(entry.holder).lastError) ?? storedErrorText(entry.holderError))
          : undefined;
      const ended = endEntry(
        ledger,
        { id, end: action === 'cancel' ? 'cancelled' : 'released', actor: 'admin', reason, detail },
        this.now(),
      );
      if (!ended.result.ok) return { ledger, result: { ok: false, code: 'UNKNOWN_ENTRY' } };
      return { ledger: ended.ledger, result: { ok: true, entry, ...(detail ? { detail } : {}) } };
    });
    this.refresh(true);
    if (!outcome.ok) return outcome;
    this.logger.info('Work queue entry managed by an admin', { entry: id, queue: outcome.entry.queue, action, by });
    if (action === 'release') {
      void this.deps
        .post(outcome.entry.holder, releasedText(outcome.entry, reason, outcome.detail))
        .catch(() => undefined);
    }
    this.wake();
    this.settleFree();
    return { ok: true };
  }

  /**
   * An admin forgets an idle lane: its history goes and an unpinned lane leaves the board (a lane named once by a test
   * or a typo). A lane with a running or waiting entry is refused (`BUSY`).
   */
  forget(queue: string, by: string): { ok: true; removed: number } | { ok: false; code: 'INVALID_QUEUE' | 'BUSY' } {
    const result = this.deps.store.mutate((ledger) => forgetQueue(ledger, queue));
    this.refresh(true);
    if (result.ok) this.logger.info('Work queue lane forgotten by an admin', { queue, removed: result.removed, by });
    return result;
  }

  /**
   * A thread that was stopped for good (its project was archived or deleted) waits in no lane any more, and nothing
   * wakes it. A lane it runs in goes to the next in line once nothing of the thread works there: at once when it is at
   * rest, else on the tick after its cut turn and the environment hand-off it asked for have ended — without the idle
   * grace. Throws when the ledger cannot be written (the next tick tries again).
   */
  dropHolder(channel: string, threadTs: string): void {
    this.refresh(true);
    this.stopped.set(`${channel}\u0000${threadTs}`, this.now());
    this.releaseStopped();
  }

  /** Take the stopped threads out of their lanes, as far as nothing of them works there ({@link dropHolder}). */
  private releaseStopped(): void {
    for (const [key, at] of [...this.stopped]) {
      const [channel, threadTs] = key.split('\u0000');
      const probe = this.safeProbe({ user: '', channel, threadTs });
      // A turn that began after the stop: the thread is told to work again, and is a holder like any other.
      if (probe.activity === 'working' && (Number(probe.activityChangedAt) || 0) > at) {
        this.stopped.delete(key);
        continue;
      }
      const busy = atWork(probe);
      const over = entriesOfHolder(this.ledger, { channel, threadTs }).filter((e) => !busy || e.state === 'waiting');
      if (over.length > 0) this.releaseAndTell(over.map(goneRelease));
      if (!busy) this.stopped.delete(key);
    }
  }

  private isStopped(holder: WorkQueueHolder): boolean {
    return this.stopped.has(`${holder.channel}\u0000${holder.threadTs}`);
  }

  /**
   * Settles once the thread holds no entry and no turn of it works (a woken turn that called `queue_done` is still
   * writing its end) — at once when that holds now.
   */
  whenFree(channel: string, threadTs: string): Promise<void> {
    this.refresh();
    if (this.free(channel, threadTs)) return Promise.resolve();
    return new Promise((resolve) => {
      const key = `${channel}\u0000${threadTs}`;
      const list = this.freeWaiters.get(key) ?? [];
      list.push(resolve);
      this.freeWaiters.set(key, list);
    });
  }

  /**
   * Give back what nobody works on; drop waiting entries whose thread is gone. A running entry's thread works on it
   * while its turn runs (up to {@link WORK_QUEUE_WORKING_MAX_MS}) or an environment hand-off it asked for runs; idle,
   * it keeps the entry for {@link WORK_QUEUE_IDLE_GRACE_MS}, waiting on a person for
   * {@link WORK_QUEUE_ASKING_GRACE_MS} — counted from the latest of its last activity change, the wake (or the grant,
   * while the wake waits) and this host's start. An entry whose wake waits for a working thread keeps its turn.
   *
   * A session stopped on a model error ({@link holderErrorOf}: its last turn's error, with when its retry fires while
   * one is armed — also once the retries ran out; nothing while a turn works) cannot say so: the host stamps that
   * error on the running entry while it holds (`holderError`, written only when it appears, changes or goes), and a
   * turn it gives back carries it into the record (`detail`) and the `⏹` line — a gone session's turn the error last
   * stamped. Both are written masked.
   */
  sweep(): void {
    this.lastSweep = this.now();
    this.refresh(true);
    const now = this.now();
    const releases: HostRelease[] = [];
    const stamps: Array<{ id: string; error: HolderLastError | undefined }> = [];
    for (const e of this.ledger.entries) {
      const probe = this.safeProbe(e.holder);
      if (!probe.exists) {
        releases.push(goneRelease(e));
        continue;
      }
      if (e.state !== 'running') continue;
      // Masked again here, whatever probe gave it: the stamp and the record are written as they will be shown.
      const shown = storedErrorText(probe.lastError);
      const error = probe.lastError && shown ? { ...probe.lastError, text: shown } : undefined;
      const reason = this.idleReason(e, probe, now);
      if (reason) {
        const detail = error?.text ?? storedErrorText(e.holderError);
        releases.push({ id: e.id, reason, ...(detail ? { detail } : {}) });
      } else if (setHolderError(this.ledger, e.id, error && { ...error, at: now }) !== this.ledger) {
        stamps.push({ id: e.id, error });
      }
    }
    if (stamps.length > 0) this.stampErrors(stamps, now);
    if (releases.length === 0) {
      this.settleFree();
      return;
    }
    this.releaseAndTell(releases);
  }

  /** Why a running entry's turn is given back now (`holder-stuck`, `holder-asking`, `holder-idle`); else nothing. */
  private idleReason(e: WorkQueueEntry, probe: HolderProbe, now: number): string | undefined {
    if (probe.handoffActive) return undefined;
    const since = Math.max(Number(probe.activityChangedAt) || 0, e.notifiedAt ?? e.grantedAt ?? 0, this.startedAt);
    if (probe.activity === 'working') return now - since > WORK_QUEUE_WORKING_MAX_MS ? 'holder-stuck' : undefined;
    const grace = probe.activity === 'waiting' ? WORK_QUEUE_ASKING_GRACE_MS : WORK_QUEUE_IDLE_GRACE_MS;
    if (now - since < grace) return undefined;
    return probe.activity === 'waiting' ? 'holder-asking' : 'holder-idle';
  }

  /** Stamp (or clear) the model errors running entries' sessions wait on. A refused write never stops the sweep. */
  private stampErrors(stamps: Array<{ id: string; error: HolderLastError | undefined }>, now: number): void {
    try {
      this.deps.store.mutate((ledger) => {
        let next = ledger;
        for (const s of stamps) next = setHolderError(next, s.id, s.error && { ...s.error, at: now });
        return { ledger: next, result: undefined };
      });
      this.refresh(true);
      for (const s of stamps) {
        this.logger.info(s.error ? 'Work queue holder stopped on a model error' : 'Work queue holder error cleared', {
          entry: s.id,
        });
      }
    } catch (error) {
      this.logger.warn('Work queue holder error not stamped', { error: (error as Error)?.message ?? String(error) });
    }
  }

  /** Release entries, tell each running one's thread (a gone thread hears nothing), wake who comes next. */
  private releaseAndTell(releases: HostRelease[]): void {
    const ended = this.release(releases);
    for (const e of ended) {
      this.logger.info('Work queue entry released by the host', { entry: e.id, queue: e.queue, reason: e.reason });
      if (e.state === 'running' && e.reason && e.reason !== 'holder-gone') {
        void this.deps.post(e.holder, releasedText(e, e.reason, e.detail)).catch(() => undefined);
      }
    }
    this.wake();
    this.settleFree();
  }

  /** The thread holds no entry and no turn of it works. */
  private free(channel: string, threadTs: string): boolean {
    if (this.holds(channel, threadTs)) return false;
    return this.safeProbe({ user: '', channel, threadTs }).activity !== 'working';
  }

  private holds(channel: string, threadTs: string): boolean {
    return this.ledger.entries.some((e) => sameHolder({ channel, threadTs }, e.holder));
  }

  private release(releases: HostRelease[]) {
    const ended = this.deps.store.mutate((ledger) => {
      const r = releaseByHost(ledger, releases, this.now());
      return { ledger: r.ledger, result: r.ended };
    });
    this.refresh(true);
    return ended;
  }

  private wake(): void {
    for (const e of this.ledger.entries) {
      if (e.state !== 'running' || e.notifiedAt !== undefined || this.waking.has(e.id)) continue;
      if (this.isStopped(e.holder)) continue;
      this.waking.add(e.id);
      this.logger.info('Work queue turn came — waking the holder', { entry: e.id, queue: e.queue });
      let settled = false;
      const done = (outcome: WakeOutcome): void => {
        if (settled) return;
        settled = true;
        try {
          if (outcome === 'injected') {
            this.deps.store.mutate((ledger) => ({ ledger: markNotified(ledger, e.id, this.now()), result: undefined }));
            this.refresh(true);
          } else if (this.due(e.id)) {
            this.releaseAndTell([{ id: e.id, reason: outcome === 'gone' ? 'holder-gone' : 'wake-expired' }]);
          }
        } catch (error) {
          this.logger.warn('Work queue wake bookkeeping failed', { entry: e.id, error: (error as Error)?.message });
        } finally {
          this.waking.delete(e.id);
        }
      };
      try {
        this.deps.deliver(e.holder, wakeText(e), done, () => this.due(e.id));
      } catch (error) {
        this.waking.delete(e.id);
        this.logger.warn('Work queue wake failed', { entry: e.id, error: (error as Error)?.message });
      }
    }
  }

  /** The entry still runs and its thread, which nobody stopped, has not been told: its wake is still due. */
  private due(id: string): boolean {
    this.refresh();
    const e = this.ledger.entries.find((x) => x.id === id);
    return e?.state === 'running' && e.notifiedAt === undefined && !this.isStopped(e.holder);
  }

  private settleFree(): void {
    for (const [key, resolvers] of [...this.freeWaiters]) {
      const [channel, threadTs] = key.split('\u0000');
      if (!this.free(channel, threadTs)) continue;
      this.freeWaiters.delete(key);
      for (const resolve of resolvers) resolve();
    }
  }

  private safeProbe(holder: WorkQueueHolder): HolderProbe {
    try {
      return this.deps.probe(holder);
    } catch (error) {
      // An unreadable session is not a gone one: keep the entry.
      this.logger.warn('Work queue holder probe failed', { error: (error as Error)?.message });
      return { exists: true, activity: 'working', activityChangedAt: this.now() };
    }
  }

  /** Re-read the ledger when the file changed (`force`: always). A broken file keeps the last good read. */
  private refresh(force = false): void {
    const stamp = this.deps.store.stamp();
    if (!force && stamp === this.seenStamp) return;
    try {
      this.ledger = this.deps.store.read();
      this.seenStamp = stamp;
    } catch (error) {
      this.logger.warn('Work queue ledger unreadable — keeping the last read', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }
}

/** The process's host (set once at boot); undefined until then — and in tests that do not set it. */
let activeHost: WorkQueueHost | undefined;

export function setActiveWorkQueueHost(host: WorkQueueHost | undefined): void {
  activeHost = host;
}

export function getActiveWorkQueueHost(): WorkQueueHost | undefined {
  return activeHost;
}
