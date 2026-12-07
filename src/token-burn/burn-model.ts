/**
 * Token burn model (pure). How fast each provider group (claude, codex, grok …) is spending what it has, and when it
 * runs out at that pace.
 *
 * Two measures per group, both from llmux `/llmux/status`:
 *
 *   - **Budget** — what the subscription windows say. Each account's weekly window reports a utilization (0..1), and
 *     an account's 100% is not another's: a Max x5 ($100) holds a quarter of a Max x20 ($200), a Pro $200 0.4 of a
 *     Pro $500. So a change in utilization is weighted by the account's plan (`auth/llmux-tiers.ts`, the dashboard's
 *     capacity unit "계정분" — the provider's top plan = 1). The group's burn per hour is Σ weight × Δutilization /
 *     hours. Only groups with plan windows (claude, codex) have a budget.
 *   - **Tokens** — llmux's own per-account counters (`totals.input_tokens + output_tokens`), every group. Informational:
 *     the forecast runs on the budget, since a plan's limit is not a token count.
 *
 * Between two readings an account's use is its utilization rise; when its weekly window reset in between, it is the
 * whole new utilization (what was used since the reset — a lower bound). A counter that went down (llmux restarted)
 * counts its new value the same way. An account in only one reading is not measured.
 *
 * The forecast walks forward from the group's usable-now remaining (capacity view `now`): it falls at the measured
 * pace and rises at each return the capacity view already plans (a weekly reset, a block lifting) by that event's
 * own gain. The gain is the one the capacity view computed at the current state, so a window that keeps being used
 * until its reset gives back more than it is credited here — the forecast errs early, never late.
 */

import type { LlmuxStatus } from '../auth/llmux-client';
import { LLMUX_TIERS, type LlmuxTierId, llmuxAccountLocalName, resolveAccountTier } from '../auth/llmux-tiers';
import { ASSUMED_TIER, type CapacityGroupView } from '../conversation/capacity-view';
import { accountGroup, groupAccounts, providerName, resetAt } from '../slack/auth/capacity';

const EPS = 1e-9;
const HOUR_S = 3600;
/** A measurement over less than this is too short to call a pace (minutes of noise). */
export const MIN_MEASURE_HOURS = 0.25;
/** A measurement over more than this is too old to call the current pace. */
export const MAX_MEASURE_HOURS = 3;
/** The forecast looks this far ahead; beyond it the group "does not run out". */
export const FORECAST_HORIZON_S = 7 * 86400;
/**
 * A pool held at zero only by blocks that lift within this long (a short cooldown on every account) is not "empty
 * now": the forecast starts from those returns. A longer block is an empty pool.
 */
export const BLOCK_GRACE_S = 15 * 60;

/** One account as one reading saw it. */
export interface AccountReading {
  /** `group|name` — the account's identity across readings. */
  key: string;
  group: string;
  /** Short name (`ai7`). */
  label: string;
  tier?: LlmuxTierId;
  /** Share of the provider's top plan; `null` when the account has no plan weight (unknown tier, API-key pool). */
  weight: number | null;
  /** The weight is {@link ASSUMED_TIER}'s, not a configured or reported plan. */
  tierAssumed?: true;
  /** Weekly window used, 0..1 (absent = not measured). */
  utilization?: number;
  /** Weekly window reset, epoch seconds (absent = not reported). */
  resetsAt?: number;
  /** llmux's input + output token counter for the account (cumulative since llmux started). */
  tokens?: number;
}

export interface BurnSample {
  /** When llmux was read, epoch ms. */
  at: number;
  accounts: AccountReading[];
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

/** One reading of every llmux account, in a shape that survives a restart (JSON). */
export function sampleFromStatus(
  status: LlmuxStatus,
  tiers: Readonly<Record<string, LlmuxTierId>>,
  nowMs: number,
): BurnSample {
  const accounts: AccountReading[] = [];
  for (const [group, rows] of groupAccounts(status.accounts ?? [])) {
    for (const account of rows) {
      const known = resolveAccountTier(
        {
          name: account.name,
          group: accountGroup(account),
          rate_limit_tier: account.rate_limit_tier,
          plan_type: account.plan_type,
        },
        tiers,
      );
      const subscription = account.type !== 'apikey' && (group === 'claude' || group === 'codex');
      const tier = subscription ? (known ?? ASSUMED_TIER[group]) : undefined;
      const reading: AccountReading = {
        key: `${group}|${account.name}`,
        group,
        label: llmuxAccountLocalName(account.name, group),
        weight: tier ? LLMUX_TIERS[tier].weight : null,
      };
      if (tier) reading.tier = tier;
      if (tier && !known) reading.tierAssumed = true;
      const week = account.seven_day;
      if (subscription && week && finite(week.utilization) && week.utilization >= 0 && week.utilization <= 1) {
        reading.utilization = week.utilization;
        const reset = resetAt(week, nowMs);
        if (reset !== undefined) reading.resetsAt = reset;
      }
      const totals = account.totals;
      if (totals && finite(totals.input_tokens) && finite(totals.output_tokens)) {
        reading.tokens = Math.max(0, totals.input_tokens) + Math.max(0, totals.output_tokens);
      }
      accounts.push(reading);
    }
  }
  return { at: nowMs, accounts };
}

/** One account's use between two readings. */
export interface AccountBurn {
  label: string;
  tier?: LlmuxTierId;
  tierAssumed?: true;
  weight: number | null;
  /** Weekly window used in between, 0..1 of this account (unweighted); absent = not measured. */
  used?: number;
  /** The window reset in between: `used` is what was used since the reset. */
  reset?: true;
  /** Weighted use, account-equivalents; absent when the account has no weight or no measure. */
  units?: number;
  /** Tokens llmux counted in between; absent = no counter in one of the readings. */
  tokens?: number;
}

/** One provider group's pace over a measurement. */
export interface GroupBurn {
  group: string;
  label: string;
  /** Account-equivalents used per hour (budget); absent when no account of the group was measured with a weight. */
  unitsPerHour?: number;
  /** Tokens per hour from llmux's counters; absent when no account had a counter in both readings. */
  tokensPerHour?: number;
  /** Accounts whose budget use was measured. */
  measured: number;
  accounts: AccountBurn[];
}

export interface BurnMeasurement {
  /** Baseline reading, epoch ms. */
  from: number;
  /** Current reading, epoch ms. */
  to: number;
  hours: number;
  groups: GroupBurn[];
}

/** An account's weekly window rolled between two readings. */
function windowReset(a: AccountReading, b: AccountReading, bAtMs: number): boolean {
  if (a.resetsAt !== undefined && a.resetsAt <= bAtMs / 1000) return true;
  // A later reset time an hour or more ahead = a new window (the end only moves when the window rolls).
  return a.resetsAt !== undefined && b.resetsAt !== undefined && b.resetsAt - a.resetsAt >= HOUR_S;
}

/** The reading's window had already ended when it was read: llmux has not re-read the account since its reset. */
function staleWindow(r: AccountReading, atMs: number): boolean {
  return r.resetsAt !== undefined && r.resetsAt <= atMs / 1000;
}

function accountBurn(a: AccountReading, aAtMs: number, b: AccountReading, bAtMs: number): AccountBurn {
  const out: AccountBurn = { label: b.label, weight: b.weight };
  if (b.tier) out.tier = b.tier;
  if (b.tierAssumed) out.tierAssumed = true;
  // A stale reading's utilization belongs to a window that has ended: reading it as use would count the last
  // window's spend again every hour until llmux re-reads the account. Such an account is not measured this time.
  const stale = staleWindow(a, aAtMs) || staleWindow(b, bAtMs);
  if (a.utilization !== undefined && b.utilization !== undefined && !stale) {
    const reset = windowReset(a, b, bAtMs);
    out.used = reset ? b.utilization : Math.max(0, b.utilization - a.utilization);
    if (reset) out.reset = true;
    if (b.weight !== null) out.units = b.weight * out.used;
  }
  if (a.tokens !== undefined && b.tokens !== undefined) {
    out.tokens = b.tokens >= a.tokens ? b.tokens - a.tokens : b.tokens;
  }
  return out;
}

/** Each group's pace between two readings (`a` earlier than `b`). */
export function measureBurn(a: BurnSample, b: BurnSample): BurnMeasurement {
  const hours = (b.at - a.at) / 3_600_000;
  const before = new Map(a.accounts.map((r) => [r.key, r]));
  const groups = new Map<string, AccountBurn[]>();
  for (const reading of b.accounts) {
    const prev = before.get(reading.key);
    if (!prev) continue;
    const rows = groups.get(reading.group) ?? [];
    rows.push(accountBurn(prev, a.at, reading, b.at));
    groups.set(reading.group, rows);
  }
  // Groups in b's order (groupAccounts already ordered them: claude, codex, grok, then the rest).
  const order = [...new Set(b.accounts.map((r) => r.group))];
  const out: GroupBurn[] = [];
  for (const group of order) {
    const accounts = groups.get(group);
    if (!accounts) continue;
    const weighted = accounts.filter((x) => x.units !== undefined);
    const counted = accounts.filter((x) => x.tokens !== undefined);
    const row: GroupBurn = { group, label: providerName(group), measured: weighted.length, accounts };
    if (hours > EPS && weighted.length > 0) {
      row.unitsPerHour = weighted.reduce((t, x) => t + (x.units ?? 0), 0) / hours;
    }
    if (hours > EPS && counted.length > 0) {
      row.tokensPerHour = counted.reduce((t, x) => t + (x.tokens ?? 0), 0) / hours;
    }
    out.push(row);
  }
  return { from: a.at, to: b.at, hours, groups: out };
}

/**
 * The reading to measure the last hour against: of the readings older than `nowMs`, the one whose age is closest to
 * an hour, kept only when its age is within [{@link MIN_MEASURE_HOURS}, {@link MAX_MEASURE_HOURS}].
 */
export function pickBaseline(samples: readonly BurnSample[], nowMs: number): BurnSample | undefined {
  let best: BurnSample | undefined;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const s of samples) {
    const ageH = (nowMs - s.at) / 3_600_000;
    if (ageH < MIN_MEASURE_HOURS || ageH > MAX_MEASURE_HOURS) continue;
    const gap = Math.abs(ageH - 1);
    if (gap < bestGap) {
      best = s;
      bestGap = gap;
    }
  }
  return best;
}

/** When a group runs out at its pace. */
export interface GroupForecast {
  group: string;
  label: string;
  /** Usable now, account-equivalents (capacity view `now`). */
  remaining: number;
  /** The counted accounts' plan total, account-equivalents. */
  total: number;
  /** Account-equivalents per hour this forecast assumes. */
  unitsPerHour: number;
  /**
   * Epoch seconds the remaining reaches zero; absent when it does not within {@link FORECAST_HORIZON_S} (or the pace
   * is zero). Equal to `atS` when the group is already empty.
   */
  emptyAt?: number;
  /** The next planned return within the horizon (a weekly reset or a block lifting). */
  nextReturn?: { account: string; at: number; gain: number };
}

/**
 * Walk forward from `remaining` at `unitsPerHour`, adding each planned return when it comes; the first time the
 * remaining reaches zero, or undefined within the horizon.
 */
export function forecastEmpty(
  remaining: number,
  unitsPerHour: number,
  returns: ReadonlyArray<{ at: number; gain: number }>,
  atS: number,
  horizonS = FORECAST_HORIZON_S,
  graceS = 0,
): number | undefined {
  const end = atS + horizonS;
  let ahead = returns.filter((r) => r.at > atS && r.at <= end && r.gain > EPS).sort((x, y) => x.at - y.at);
  let t = atS;
  let left = remaining;
  if (left <= EPS) {
    // Empty now, unless every block lifts within the grace: then the walk starts when they have.
    // The walk below then spends between this and any later return, as it does everywhere else.
    const first = ahead[0];
    if (!first || first.at > atS + graceS) return atS;
    left = first.gain;
    t = first.at;
    ahead = ahead.slice(1);
  }
  if (!(unitsPerHour > EPS)) return undefined;
  const perS = unitsPerHour / HOUR_S;
  for (const r of ahead) {
    const zeroAt = t + left / perS;
    if (zeroAt <= r.at) return zeroAt;
    left -= (r.at - t) * perS;
    left += r.gain;
    t = r.at;
  }
  const zeroAt = t + left / perS;
  return zeroAt <= end ? zeroAt : undefined;
}

/** The forecast of one capacity group at the measured pace. */
export function forecastGroup(view: CapacityGroupView, unitsPerHour: number, atS: number): GroupForecast {
  const returns = view.events.filter((e) => e.dNow > EPS).map((e) => ({ at: e.at, gain: e.dNow, account: e.account }));
  const out: GroupForecast = {
    group: view.group,
    label: view.label,
    remaining: view.now,
    total: view.total,
    unitsPerHour,
  };
  const emptyAt = forecastEmpty(view.now, unitsPerHour, returns, atS, FORECAST_HORIZON_S, BLOCK_GRACE_S);
  if (emptyAt !== undefined) out.emptyAt = emptyAt;
  const next = returns.filter((r) => r.at > atS).sort((x, y) => x.at - y.at)[0];
  if (next) out.nextReturn = { account: next.account, at: next.at, gain: next.gain };
  return out;
}

/** The group runs out within `thresholdHours` of `atS` (already empty counts). */
export function runsOutWithin(forecast: GroupForecast, atS: number, thresholdHours: number): boolean {
  return forecast.emptyAt !== undefined && forecast.emptyAt - atS <= thresholdHours * HOUR_S;
}
