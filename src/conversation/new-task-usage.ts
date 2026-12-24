/**
 * Dashboard "New task" — inputs for the quota battery (SSOT 2026-10-23 T3/T5),
 * plus a small TTL cache so opening the composer does not hammer llmux or Slack.
 *
 * The battery reads the `/llmux/status` accounts (utilization 0..1, model-scoped
 * weekly windows) through the same helpers the `auth` card uses
 * (`src/slack/auth/capacity.ts`), so the dashboard and Slack agree. There is no
 * 5-hour window (2026-11): a `five_hour` an older llmux still sends is not read.
 *
 * Only routable accounts count: blocked, auth-failed and API-key accounts are
 * left out of the battery.
 */

import type { LlmuxAccount } from '../auth/llmux-client';
import { accountGroup, collectScopedWindows, remaining, resetAt } from '../slack/auth/capacity';
import type { UsageAccountView, UsageWindowView } from './new-task';

function llmuxWindow(label: string, window: Parameters<typeof remaining>[0], nowMs: number): UsageWindowView {
  const view: UsageWindowView = { label };
  const left = remaining(window, nowMs);
  if (left !== undefined) view.remaining = left;
  const at = window ? resetAt(window, nowMs) : undefined;
  if (at !== undefined) view.resetsAt = at;
  return view;
}

/** llmux pool → battery inputs. */
export function llmuxAccountsToUsage(accounts: LlmuxAccount[], nowMs: number): UsageAccountView[] {
  return accounts
    .filter((a) => !a.blocked && a.status !== 'auth_failed' && a.type !== 'apikey')
    .map((a) => ({
      group: accountGroup(a),
      windows: [
        llmuxWindow('7d', a.seven_day, nowMs),
        ...collectScopedWindows(a).map(({ label, window }) => llmuxWindow(label, window, nowMs)),
      ],
      unavailable:
        a.status === 'cooldown' || (Number.isFinite(a.cooldown_until) && (a.cooldown_until ?? 0) > nowMs / 1000),
    }));
}

/**
 * A per-key TTL cache over an async loader. A failed load is not cached (the
 * caller sees the error and the next call retries); `fresh` bypasses the
 * cached value — used for the authorization re-check right before a task is
 * posted.
 */
export function createTtlCache<K, V>(load: (key: K) => Promise<V>, ttlMs: number, now: () => number = Date.now) {
  const entries = new Map<K, { value: V; at: number }>();
  // Bumped by invalidate: a load that started before it never fills the cache with what it read (it is stale).
  const generations = new Map<K, number>();
  return {
    async get(key: K, options: { fresh?: boolean } = {}): Promise<V> {
      const hit = entries.get(key);
      if (!options.fresh && hit && now() - hit.at < ttlMs) return hit.value;
      const generation = generations.get(key) ?? 0;
      const value = await load(key);
      if ((generations.get(key) ?? 0) === generation) entries.set(key, { value, at: now() });
      return value;
    },
    /** Forget one key: its next `get` loads again, and a load already under way does not refill it. */
    invalidate(key: K): void {
      entries.delete(key);
      generations.set(key, (generations.get(key) ?? 0) + 1);
    },
  };
}
