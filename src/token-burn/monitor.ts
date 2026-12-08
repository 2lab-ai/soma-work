/**
 * Token burn monitor. Every hour it reads llmux, measures each provider group's pace against the reading about an
 * hour old, forecasts when each runs out (burn-model.ts), and when a provider is forecast to run out within the
 * admin's threshold (3 hours by default) it posts to the alert channel at once: one channel message that calls the
 * chosen people, then the detail — with the three sessions that spent the most tokens in the last hour — and the
 * record in its thread (alert-message.ts).
 *
 * One alert per episode: while the forecast stays under the threshold, each hourly check posts its fresh numbers
 * in the same thread without calling anyone again; when it no longer does, the thread gets a 해소 reply and the
 * next time it happens is a new alert. The admin's switch turns posting off, not measuring.
 *
 * State (`DATA_DIR/token-burn-state.json`, atomic with a `.bak`): the readings of the last hours (the baseline
 * survives a restart), one summary row per check for a week (the settings tab's history), and the open episodes.
 * A state file that cannot be read is not overwritten; the monitor then measures in memory only.
 */

import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import type { LlmuxStatus } from '../auth/llmux-client';
import type { LlmuxTierId } from '../auth/llmux-tiers';
import { buildCapacityView, type CapacityView } from '../conversation/capacity-view';
import { Logger } from '../logger';
import type { MetricsEvent } from '../metrics/types';
import {
  clearedMessage,
  detailMessage,
  type GroupStatus,
  recordMessage,
  rootMessage,
  type TopSessionLine,
} from './alert-message';
import { type EffectiveAlertTargets, effectiveAlertTargets, type TokenAlertSettingsData } from './alert-settings';
import {
  type BurnMeasurement,
  type BurnSample,
  forecastGroup,
  measureBurn,
  pickBaseline,
  runsOutWithin,
  sampleFromStatus,
} from './burn-model';
import { type GroupOfModel, topSessionsByTokens } from './top-sessions';

const logger = new Logger('TokenBurnMonitor');
const warn = (message: string, detail?: unknown) => logger.warn(message, detail);

export const TOKEN_BURN_STATE_FILE = 'token-burn-state.json';
export const CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** The first check after boot waits at least this long (Slack and llmux settle first). */
const FIRST_CHECK_MIN_DELAY_MS = 60 * 1000;
/** Readings older than this are not kept (a baseline is at most 3 hours old). */
const SAMPLE_KEEP_MS = 6 * 60 * 60 * 1000;
const MAX_SAMPLES = 24;
const HISTORY_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const TOP_SESSIONS_WINDOW_MS = 60 * 60 * 1000;
/**
 * An open episode clears only when the forecast is this many times the threshold away (or there is none within the
 * horizon): a forecast hovering around the threshold must not page people at every crossing.
 */
export const CLEAR_FACTOR = 1.5;
/** An episode whose thread has had nothing for this long is over (the daemon was down, the setting changed …). */
const EPISODE_STALE_MS = 3 * CHECK_INTERVAL_MS;
/** Slack answers that mean the episode's thread can never be posted to again. */
const DEAD_THREAD_ERRORS = new Set([
  'is_archived',
  'not_in_channel',
  'channel_not_found',
  'thread_not_found',
  'message_not_found',
]);

function slackError(error: unknown): string {
  return (error as { data?: { error?: string } })?.data?.error || (error as Error)?.message || 'unknown';
}

/** The episode may close: a forecast exists and is well past the threshold. No forecast keeps it open. */
export function clears(g: GroupStatus, atS: number, thresholdHours: number): boolean {
  const f = g.forecast;
  if (!f || g.alert) return false;
  return f.emptyAt === undefined || f.emptyAt - atS > CLEAR_FACTOR * thresholdHours * 3600;
}

/** One provider group in one check's summary row. */
export interface HistoryGroup {
  group: string;
  label: string;
  unitsPerHour?: number;
  tokensPerHour?: number;
  remaining?: number;
  total?: number;
  /** Epoch seconds. */
  emptyAt?: number;
  alert: boolean;
}

export interface HistoryRow {
  /** Epoch ms of the check. */
  at: number;
  /** Hours the pace was measured over; absent when there was no baseline. */
  hours?: number;
  groups: HistoryGroup[];
}

export interface Episode {
  /** Epoch ms the alert went out. */
  startedAt: number;
  channel: string;
  ts: string;
  /** Epoch ms of the last post in the thread, or of the last check that still watched it (the hysteresis band). */
  lastPostAt: number;
  /** The record reply has not reached the thread yet: the next update in the thread carries it. */
  recordPending?: true;
  /** The alert channel as configured when the episode opened (`#name` or id): a different one now ends it. */
  target?: string;
}

interface StateFile {
  version: 1;
  samples: BurnSample[];
  history: HistoryRow[];
  episodes: Record<string, Episode>;
}

/** A stored account reading the measurement can use: an identity and numbers where it has numbers. */
function validReading(r: unknown): r is BurnSample['accounts'][number] {
  if (!r || typeof r !== 'object') return false;
  const a = r as Record<string, unknown>;
  const num = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v));
  return (
    typeof a.key === 'string' &&
    typeof a.group === 'string' &&
    typeof a.label === 'string' &&
    (a.weight === null || (typeof a.weight === 'number' && Number.isFinite(a.weight))) &&
    num(a.utilization) &&
    num(a.resetsAt) &&
    num(a.tokens)
  );
}

function parseState(raw: unknown): StateFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) throw new Error(`unknown version ${String(r.version)}`);
  const samples = Array.isArray(r.samples)
    ? (r.samples as BurnSample[])
        .filter((s) => s && typeof s.at === 'number' && Array.isArray(s.accounts))
        .map((s) => ({ at: s.at, accounts: s.accounts.filter(validReading) }))
    : [];
  const history = Array.isArray(r.history)
    ? (r.history as HistoryRow[]).filter((h) => h && typeof h.at === 'number' && Array.isArray(h.groups))
    : [];
  const episodes: Record<string, Episode> = {};
  if (r.episodes && typeof r.episodes === 'object' && !Array.isArray(r.episodes)) {
    for (const [group, e] of Object.entries(r.episodes as Record<string, Episode>)) {
      if (e && typeof e.ts === 'string' && typeof e.channel === 'string' && typeof e.startedAt === 'number') {
        episodes[group] = e;
      }
    }
  }
  return { version: 1, samples, history, episodes };
}

/** The monitor's file; a file it could not read is left alone and the monitor keeps its state in memory. */
export class TokenBurnState {
  private data: StateFile = { version: 1, samples: [], history: [], episodes: {} };
  private writable = true;
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, TOKEN_BURN_STATE_FILE);
    try {
      this.data = readJsonWithBackup(this.file, parseState, { warn }) ?? this.data;
    } catch (error) {
      this.writable = false;
      logger.error('Token burn state unreadable — measuring in memory, file left untouched', {
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  get samples(): readonly BurnSample[] {
    return this.data.samples;
  }
  get history(): readonly HistoryRow[] {
    return this.data.history;
  }
  get episodes(): Readonly<Record<string, Episode>> {
    return this.data.episodes;
  }

  update(change: (data: StateFile) => void): void {
    change(this.data);
    if (!this.writable) return;
    try {
      atomicWriteJson(this.file, this.data, { warn });
    } catch (error) {
      logger.warn('Token burn state not saved', { error: (error as Error)?.message ?? String(error) });
    }
  }
}

/** What llmux answered: a status, or why there is none (llmux not in use). */
export type StatusRead = { ok: true; status: LlmuxStatus } | { ok: false; reason: string };

export interface TokenBurnMonitorDeps {
  readStatus(): Promise<StatusRead>;
  tiers(): Readonly<Record<string, LlmuxTierId>>;
  /** Metrics events covering [sinceMs, untilMs] (more is fine — they are filtered). */
  readEvents(sinceMs: number, untilMs: number): Promise<MetricsEvent[]>;
  groupOfModel: GroupOfModel;
  /** The session's web UI (dashboard) link. */
  sessionUrl(ownerId: string, sessionKey: string): string | undefined;
  /** The session's title when it may be shown in the alert channel (a private task's never is — boot.ts). */
  sessionTitle?(sessionKey: string): string | undefined;
  settings(): TokenAlertSettingsData;
  defaults(): { releaseChannel?: string; admins: readonly string[] };
  slack: {
    /** `#name` or id → channel id; null when it cannot be found. */
    resolveChannel(channel: string): Promise<string | null>;
    post(channel: string, text: string, threadTs?: string): Promise<{ ts?: string }>;
  };
  settingsUrl?(): string | undefined;
  state: TokenBurnState;
  now?(): number;
}

export type PostOutcome =
  | { group: string; kind: 'alert' | 'update' | 'cleared'; channel: string; ts?: string }
  | { group: string; kind: 'skipped'; reason: string }
  | { group: string; kind: 'failed'; reason: string };

export interface CheckResult {
  /** Epoch ms. */
  at: number;
  trigger: 'schedule' | 'manual';
  /** Why nothing was measured (llmux not in use, unreachable). */
  unavailable?: string;
  measurement?: BurnMeasurement;
  groups: GroupStatus[];
  targets: EffectiveAlertTargets;
  posts: PostOutcome[];
}

function capacityGroup(view: CapacityView, group: string) {
  return view.groups.find((g) => g.group === group && g.state !== 'unknown');
}

/** Every group of the check: the capacity view's (with a budget) and any other llmux group with a token pace. */
export function groupStatuses(
  view: CapacityView,
  measurement: BurnMeasurement | undefined,
  atS: number,
  thresholdHours: number,
): GroupStatus[] {
  const out: GroupStatus[] = [];
  const seen = new Set<string>();
  for (const cap of view.groups) {
    seen.add(cap.group);
    const burn = measurement?.groups.find((g) => g.group === cap.group);
    const status: GroupStatus = { group: cap.group, label: cap.label, budget: true, alert: false };
    if (burn) status.burn = burn;
    const counted = capacityGroup(view, cap.group);
    // A pace needs a measurement; an empty pool is empty without one.
    const pace = burn?.unitsPerHour;
    if (counted && (pace !== undefined || counted.now <= 1e-9)) {
      status.forecast = forecastGroup(counted, pace ?? 0, atS);
      status.alert = runsOutWithin(status.forecast, atS, thresholdHours);
    }
    out.push(status);
  }
  for (const burn of measurement?.groups ?? []) {
    if (seen.has(burn.group)) continue;
    out.push({ group: burn.group, label: burn.label, budget: false, burn, alert: false });
  }
  return out;
}

function historyRow(at: number, measurement: BurnMeasurement | undefined, groups: GroupStatus[]): HistoryRow {
  return {
    at,
    ...(measurement ? { hours: Math.round(measurement.hours * 1000) / 1000 } : {}),
    groups: groups.map((g) => ({
      group: g.group,
      label: g.label,
      ...(g.burn?.unitsPerHour !== undefined ? { unitsPerHour: g.burn.unitsPerHour } : {}),
      ...(g.burn?.tokensPerHour !== undefined ? { tokensPerHour: g.burn.tokensPerHour } : {}),
      ...(g.forecast ? { remaining: g.forecast.remaining, total: g.forecast.total } : {}),
      ...(g.forecast?.emptyAt !== undefined ? { emptyAt: g.forecast.emptyAt } : {}),
      alert: g.alert,
    })),
  };
}

export class TokenBurnMonitor {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<CheckResult> | null = null;
  private last: CheckResult | null = null;

  constructor(private readonly deps: TokenBurnMonitorDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Start the hourly checks: the first one an hour after the last stored reading (at least a minute from now). */
  start(): void {
    if (this.timer) return;
    const samples = this.deps.state.samples;
    const lastAt = samples.length > 0 ? samples[samples.length - 1].at : undefined;
    const due = lastAt !== undefined ? lastAt + CHECK_INTERVAL_MS - this.now() : 0;
    this.schedule(Math.min(CHECK_INTERVAL_MS, Math.max(FIRST_CHECK_MIN_DELAY_MS, due)));
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.check('schedule')
        .catch((error) => logger.warn('Token burn check failed', { error: (error as Error)?.message }))
        .finally(() => {
          if (this.timer) this.schedule(CHECK_INTERVAL_MS);
        });
    }, delayMs);
    this.timer.unref?.();
  }

  lastResult(): CheckResult | null {
    return this.last;
  }

  history(): readonly HistoryRow[] {
    return this.deps.state.history;
  }

  episodes(): Readonly<Record<string, Episode>> {
    return this.deps.state.episodes;
  }

  /** One check now; a check already running is shared. */
  check(trigger: 'schedule' | 'manual'): Promise<CheckResult> {
    if (this.running) return this.running;
    this.running = this.run(trigger).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(trigger: 'schedule' | 'manual'): Promise<CheckResult> {
    const at = this.now();
    const atS = at / 1000;
    const targets = effectiveAlertTargets(this.deps.settings(), this.deps.defaults());
    const read = await this.deps.readStatus();
    if (!read.ok) {
      const result: CheckResult = { at, trigger, unavailable: read.reason, groups: [], targets, posts: [] };
      this.last = result;
      return result;
    }
    const tiers = this.deps.tiers();
    const sample = sampleFromStatus(read.status, tiers, at);
    const view = buildCapacityView(read.status, tiers, at);
    const baseline = pickBaseline(this.deps.state.samples, at);
    const measurement = baseline ? measureBurn(baseline, sample) : undefined;
    const groups = groupStatuses(view, measurement, atS, targets.thresholdHours);

    this.deps.state.update((data) => {
      data.samples = [...data.samples.filter((s) => at - s.at <= SAMPLE_KEEP_MS && s.at < at), sample].slice(
        -MAX_SAMPLES,
      );
      data.history = [...data.history.filter((h) => at - h.at <= HISTORY_KEEP_MS), historyRow(at, measurement, groups)];
    });

    const posts: PostOutcome[] = [];
    for (const g of groups) {
      const outcome = await this.post(g, groups, measurement, targets, atS);
      if (outcome) posts.push(outcome);
    }
    const result: CheckResult = { at, trigger, ...(measurement ? { measurement } : {}), groups, targets, posts };
    this.last = result;
    if (groups.some((g) => g.alert)) {
      logger.info('Token burn: provider forecast to run out', {
        groups: groups.filter((g) => g.alert).map((g) => ({ group: g.group, emptyAt: g.forecast?.emptyAt })),
      });
    }
    return result;
  }

  /** The top sessions, or null when the metrics could not be read (not the same as none). */
  private async topSessions(group: string, untilMs: number): Promise<TopSessionLine[] | null> {
    const sinceMs = untilMs - TOP_SESSIONS_WINDOW_MS;
    let events: MetricsEvent[];
    try {
      events = await this.deps.readEvents(sinceMs, untilMs);
    } catch (error) {
      logger.warn('Token burn: metrics read failed — alert goes without sessions', {
        error: (error as Error)?.message,
      });
      return null;
    }
    const rows = topSessionsByTokens(events, { sinceMs, untilMs, limit: 3, group, groupOf: this.deps.groupOfModel });
    return rows.map((row) => ({
      title: this.deps.sessionTitle?.(row.sessionKey) || `${row.ownerName}의 세션`,
      url: this.deps.sessionUrl(row.ownerId, row.sessionKey),
      ownerName: row.ownerName,
      tokens: row.tokens,
      costUsd: row.costUsd,
      turns: row.turns,
    }));
  }

  private record(measurement: BurnMeasurement | undefined, targets: EffectiveAlertTargets): string {
    return recordMessage({
      measurement,
      thresholdHours: targets.thresholdHours,
      settingsUrl: this.deps.settingsUrl?.(),
    });
  }

  private dropEpisode(group: string): void {
    this.deps.state.update((data) => {
      delete data.episodes[group];
    });
  }

  private async post(
    g: GroupStatus,
    all: GroupStatus[],
    measurement: BurnMeasurement | undefined,
    targets: EffectiveAlertTargets,
    atS: number,
  ): Promise<PostOutcome | undefined> {
    const atMs = atS * 1000;
    let episode: Episode | undefined = this.deps.state.episodes[g.group];
    // Housekeeping first: an episode nobody has heard of for hours, or one opened before alerts were turned off, is
    // over — the next crisis pages afresh instead of replying in a forgotten thread.
    if (episode && (atMs - episode.lastPostAt > EPISODE_STALE_MS || !targets.enabled)) {
      this.dropEpisode(g.group);
      episode = undefined;
    }
    // The admin pointed alerts elsewhere: nothing more goes to the old thread — no update, no 해소 — even when the
    // new channel cannot be found (the people of the old channel may no longer be meant to read it).
    if (episode && episode.target !== undefined && episode.target !== targets.channel) {
      this.dropEpisode(g.group);
      episode = undefined;
    }
    if (!g.alert) {
      if (!episode) return undefined;
      if (!clears(g, atS, targets.thresholdHours)) {
        // Measured, but inside the hysteresis band: the episode is still watched, so it does not go stale. A check
        // with no forecast does not count — after hours of that the episode ends.
        if (g.forecast) {
          this.deps.state.update((data) => {
            const open = data.episodes[g.group];
            if (open) open.lastPostAt = atMs;
          });
        }
        return undefined;
      }
      // Closed before the post: a 해소 that fails to post must not keep the episode open for good.
      this.dropEpisode(g.group);
      try {
        await this.deps.slack.post(episode.channel, clearedMessage(g, atS, targets.thresholdHours), episode.ts);
        return { group: g.group, kind: 'cleared', channel: episode.channel, ts: episode.ts };
      } catch (error) {
        const reason = slackError(error);
        logger.warn('Token burn 해소 post failed (episode closed anyway)', { group: g.group, reason });
        return { group: g.group, kind: 'failed', reason };
      }
    }
    if (!targets.enabled) return { group: g.group, kind: 'skipped', reason: 'alerts are off' };
    // No channel to post to any more (the setting and the release-notes channel both gone): nothing is posted, not
    // even into the old thread, and the episode ends.
    if (!targets.channel) {
      if (episode) this.dropEpisode(g.group);
      return { group: g.group, kind: 'skipped', reason: 'no alert channel configured' };
    }
    const { slack } = this.deps;
    try {
      const channel = targets.channel ? await slack.resolveChannel(targets.channel) : null;
      // The alert channel moved: the old thread is left, the new channel gets its own alert.
      if (episode && channel && episode.channel !== channel) {
        this.dropEpisode(g.group);
        episode = undefined;
      }
      const top = await this.topSessions(g.group, atMs);
      if (episode) {
        try {
          await slack.post(
            episode.channel,
            detailMessage({ phase: 'update', group: g, all, top, atS, measurement }),
            episode.ts,
          );
          this.deps.state.update((data) => {
            const open = data.episodes[g.group];
            if (open) open.lastPostAt = atMs;
          });
          if (episode.recordPending) {
            // The first alert's record never reached the thread: it goes now, after the update.
            await slack.post(episode.channel, this.record(measurement, targets), episode.ts);
            this.deps.state.update((data) => {
              const open = data.episodes[g.group];
              if (open) delete open.recordPending;
            });
          }
          return { group: g.group, kind: 'update', channel: episode.channel, ts: episode.ts };
        } catch (error) {
          const reason = slackError(error);
          if (!DEAD_THREAD_ERRORS.has(reason)) throw error;
          // The thread is gone for good (archived, bot removed …): drop it and page afresh below.
          logger.warn('Token burn alert thread is gone — opening a new alert', { group: g.group, reason });
          this.dropEpisode(g.group);
        }
      }
      if (!targets.channel) return { group: g.group, kind: 'skipped', reason: 'no alert channel configured' };
      if (!channel) return { group: g.group, kind: 'failed', reason: `channel ${targets.channel} not found` };
      const root = await slack.post(channel, rootMessage(g, atS, targets.mentions));
      if (!root.ts) return { group: g.group, kind: 'failed', reason: 'Slack returned no message ts' };
      // The episode is open once the channel message is out: a failed thread reply must not re-alert next hour.
      this.deps.state.update((data) => {
        data.episodes[g.group] = {
          startedAt: atMs,
          channel,
          ts: root.ts as string,
          lastPostAt: atMs,
          recordPending: true,
          ...(targets.channel ? { target: targets.channel } : {}),
        };
      });
      // A detail that fails is carried by the next hourly update; a record that fails is posted with it (recordPending).
      await slack.post(channel, detailMessage({ phase: 'start', group: g, all, top, atS, measurement }), root.ts);
      await slack.post(channel, this.record(measurement, targets), root.ts);
      this.deps.state.update((data) => {
        const open = data.episodes[g.group];
        if (open) delete open.recordPending;
      });
      return { group: g.group, kind: 'alert', channel, ts: root.ts };
    } catch (error) {
      const reason = slackError(error);
      logger.warn('Token burn alert post failed', { group: g.group, reason });
      return { group: g.group, kind: 'failed', reason };
    }
  }
}

let active: TokenBurnMonitor | undefined;

export function setActiveTokenBurnMonitor(next: TokenBurnMonitor | undefined): void {
  active = next;
}

export function getActiveTokenBurnMonitor(): TokenBurnMonitor | undefined {
  return active;
}
