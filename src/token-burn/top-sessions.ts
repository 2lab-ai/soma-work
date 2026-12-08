/**
 * The sessions that used the most tokens in a time window (pure), from the per-turn `token_usage` metrics events
 * (`metrics/types.ts` TokenUsageMetadata — one event per finished agent loop, carrying that turn's own spend).
 *
 * Tokens = input + output + cache read + cache creation. With a provider group, only that group's models count
 * (the turn's per-model breakdown when it has one, else its model): a Claude alert names the sessions spending
 * Claude. A turn still running has not emitted its event yet, so its spend shows once it ends.
 */

import type { MetricsEvent, ModelTokenUsage } from '../metrics/types';

export interface SessionTokenUse {
  sessionKey: string;
  ownerId: string;
  ownerName: string;
  conversationId?: string;
  tokens: number;
  costUsd: number;
  turns: number;
  /** Models that spent in the window, most tokens first. */
  models: string[];
}

export type GroupOfModel = (model: string) => string | undefined;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function tokensOf(u: Partial<ModelTokenUsage> | undefined): number {
  if (!u) return 0;
  return num(u.inputTokens) + num(u.outputTokens) + num(u.cacheReadInputTokens) + num(u.cacheCreationInputTokens);
}

/** One turn's spend per model. */
function spendByModel(meta: Record<string, unknown>): Array<{ model: string; tokens: number; costUsd: number }> {
  const breakdown = meta.modelBreakdown;
  if (breakdown && typeof breakdown === 'object' && !Array.isArray(breakdown)) {
    const rows = Object.entries(breakdown as Record<string, Partial<ModelTokenUsage>>).map(([model, u]) => ({
      model,
      tokens: tokensOf(u),
      costUsd: num(u?.costUsd),
    }));
    if (rows.length > 0) return rows;
  }
  const model = typeof meta.model === 'string' && meta.model ? meta.model : 'unknown';
  return [{ model, tokens: tokensOf(meta as Partial<ModelTokenUsage>), costUsd: num(meta.costUsd) }];
}

/**
 * The `limit` sessions with the most tokens in [sinceMs, untilMs], most first. With `group`, only models
 * `groupOf` places in that group count, and a session that spent none there is left out.
 */
export function topSessionsByTokens(
  events: readonly MetricsEvent[],
  opts: { sinceMs: number; untilMs: number; limit?: number; group?: string; groupOf?: GroupOfModel },
): SessionTokenUse[] {
  const rows = new Map<string, SessionTokenUse & { byModel: Map<string, number> }>();
  for (const event of events) {
    if (event.eventType !== 'token_usage') continue;
    if (event.timestamp < opts.sinceMs || event.timestamp > opts.untilMs) continue;
    const meta = (event.metadata ?? {}) as Record<string, unknown>;
    const sessionKey = (typeof meta.sessionKey === 'string' && meta.sessionKey) || event.sessionKey;
    if (!sessionKey) continue;
    let spent = spendByModel(meta);
    if (opts.group) spent = spent.filter((s) => opts.groupOf?.(s.model) === opts.group);
    const tokens = spent.reduce((t, s) => t + s.tokens, 0);
    if (tokens <= 0) continue;
    let row = rows.get(sessionKey);
    if (!row) {
      row = {
        sessionKey,
        ownerId: event.userId,
        ownerName: event.userName,
        tokens: 0,
        costUsd: 0,
        turns: 0,
        models: [],
        byModel: new Map(),
      };
      rows.set(sessionKey, row);
    }
    if (typeof meta.conversationId === 'string' && meta.conversationId) row.conversationId = meta.conversationId;
    row.tokens += tokens;
    row.costUsd += spent.reduce((t, s) => t + s.costUsd, 0);
    row.turns += 1;
    for (const s of spent) row.byModel.set(s.model, (row.byModel.get(s.model) ?? 0) + s.tokens);
  }
  return [...rows.values()]
    .sort((a, b) => b.tokens - a.tokens || a.sessionKey.localeCompare(b.sessionKey))
    .slice(0, opts.limit ?? 3)
    .map(({ byModel, ...row }) => ({
      ...row,
      models: [...byModel].sort((a, b) => b[1] - a[1]).map(([model]) => model),
    }));
}

/**
 * The provider group of a model id when no catalog knows it: by the id's family name. `undefined` for a name
 * that says nothing.
 */
export function groupOfModelName(model: string): string | undefined {
  const id = model.toLowerCase();
  if (/(^|[/:.-])(claude|opus|sonnet|haiku|fable)/.test(id)) return 'claude';
  if (/(^|[/:.-])(gpt|codex|o[1-9])(\b|[-.])/.test(id) || id.startsWith('gpt') || id.includes('codex')) return 'codex';
  if (/(^|[/:.-])grok/.test(id)) return 'grok';
  return undefined;
}
