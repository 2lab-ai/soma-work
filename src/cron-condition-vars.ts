/**
 * The values a cron condition or prompt value reads, at the fire (somalib/cron/cron-condition.ts names them).
 *
 * - `kst.*` / `utc.*` — the fire's clock.
 * - `claude.*` / `codex.*` — llmux capacity in the dashboard's unit (계정분, a provider's top plan = 1), from the
 *   same view the dashboard's LLM capacity tile draws (conversation/capacity-view.ts):
 *     subscriptions = usable now (`now`), week = left this week, total = the counted accounts, percent =
 *     subscriptions / total × 100, accounts = how many accounts llmux lists for the provider.
 *   A provider llmux lists no account for reads 0 everywhere. A provider whose accounts are all uncounted (held,
 *   unmeasured, untiered — the view's `unknown`) has no capacity value: asking for one is a read that failed, so a
 *   condition on it does not fire (fail closed) instead of reading 0.
 *
 * llmux is read only when a capacity variable is asked for, once per call. A read that fails (llmux not in use,
 * unreachable, refused) is an outcome, not a throw: the caller does not fire on a value it could not read.
 */

import { getAuthRuntimeSnapshot } from './auth/auth-runtime';
import { fetchLlmuxStatus } from './auth/llmux-client';
import { getLlmuxAccountTiers } from './config';
import { buildCapacityView, type CapacityView } from './conversation/capacity-view';

export type CronVariablesRead = { ok: true; vars: Record<string, number> } | { ok: false; reason: string };

/** How long a fire waits for llmux before it gives up (and does not fire). */
const LLMUX_TIMEOUT_MS = 5_000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const CAPACITY_GROUPS = ['claude', 'codex'] as const;

/** Where capacity comes from — injectable for tests. */
export type CapacityReader = () => Promise<CapacityView>;

async function readLlmuxCapacity(): Promise<CapacityView> {
  const mode = getAuthRuntimeSnapshot().mode;
  if (mode !== 'llmux') {
    return { available: false, reason: `auth mode is ${mode} — llmux not in use`, fetchedAtMs: Date.now(), groups: [] };
  }
  const status = await fetchLlmuxStatus({ timeoutMs: LLMUX_TIMEOUT_MS });
  return buildCapacityView(status, getLlmuxAccountTiers(), Date.now());
}

function clockVars(zone: 'kst' | 'utc', at: Date): Record<string, number> {
  const d = new Date(at.getTime() + (zone === 'kst' ? KST_OFFSET_MS : 0));
  return {
    [`${zone}.hour`]: d.getUTCHours(),
    [`${zone}.minute`]: d.getUTCMinutes(),
    [`${zone}.weekday`]: d.getUTCDay(),
    [`${zone}.day`]: d.getUTCDate(),
    [`${zone}.month`]: d.getUTCMonth() + 1,
  };
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

/** The capacity variables of every provider, from a capacity view. An `unknown` provider has only `accounts`. */
export function capacityVars(view: CapacityView): Record<string, number> {
  const vars: Record<string, number> = {};
  for (const group of CAPACITY_GROUPS) {
    const g = view.groups.find((row) => row.group === group);
    vars[`${group}.accounts`] = g ? g.accountCount : 0;
    if (g?.state === 'unknown') continue;
    const now = g ? g.now : 0;
    const total = g ? g.total : 0;
    vars[`${group}.subscriptions`] = round4(now);
    vars[`${group}.week`] = round4(g ? g.week : 0);
    vars[`${group}.total`] = round4(total);
    vars[`${group}.percent`] = total > 0 ? round4((now / total) * 100) : 0;
  }
  return vars;
}

/** The values of `names` at `at`. Reads llmux only when a `claude.*` / `codex.*` name is among them. */
export async function readCronVariables(
  names: readonly string[],
  at: Date,
  readCapacity: CapacityReader = readLlmuxCapacity,
): Promise<CronVariablesRead> {
  const vars: Record<string, number> = { ...clockVars('kst', at), ...clockVars('utc', at) };
  if (!names.some((name) => CAPACITY_GROUPS.some((group) => name.startsWith(`${group}.`)))) return { ok: true, vars };
  let view: CapacityView;
  try {
    view = await readCapacity();
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const why =
      status === 401 || status === 403
        ? 'llmux admin credential required'
        : typeof status === 'number'
          ? `llmux error (HTTP ${status})`
          : 'llmux unreachable';
    return { ok: false, reason: `could not read LLM capacity: ${why}` };
  }
  if (!view.available) return { ok: false, reason: `could not read LLM capacity: ${view.reason ?? 'unavailable'}` };
  const read = { ...vars, ...capacityVars(view) };
  const missing = names.filter((name) => !(name in read));
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `could not read LLM capacity: no counted account for ${missing.join(', ')} (all held, unmeasured or untiered)`,
    };
  }
  return { ok: true, vars: read };
}
