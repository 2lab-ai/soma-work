import { describe, expect, it } from 'vitest';
import type { LlmuxAccount, LlmuxStatus } from '../../auth/llmux-client';
import type { CapacityGroupView } from '../../conversation/capacity-view';
import {
  type BurnSample,
  forecastEmpty,
  forecastGroup,
  measureBurn,
  pickBaseline,
  runsOutWithin,
  sampleFromStatus,
} from '../burn-model';

const HOUR_MS = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 9, 0, 0);
const T0_S = T0 / 1000;

function acct(over: Partial<LlmuxAccount> & { name: string }): LlmuxAccount {
  return { type: 'oauth', status: 'ok', order: 1, ...over } as LlmuxAccount;
}
function week(utilization: number, resetsAt = T0_S + 3 * 86400) {
  return { utilization, resets_at: resetsAt, resets_in_secs: 0 };
}
function status(accounts: LlmuxAccount[]): LlmuxStatus {
  return { current: null, accounts };
}

describe('sampleFromStatus', () => {
  it('weighs every subscription account by its plan: x5 = 0.25 of x20, Pro $200 = 0.4 of Pro $500', () => {
    const s = sampleFromStatus(
      status([
        acct({
          name: 'claude:ai1@x.io',
          group: 'claude',
          seven_day: week(0.5),
          rate_limit_tier: 'default_claude_max_5x',
        }),
        acct({
          name: 'claude:ai2@x.io',
          group: 'claude',
          seven_day: week(0.1),
          rate_limit_tier: 'default_claude_max_20x',
        }),
        acct({ name: 'codex:ai1@x.io', group: 'codex', type: 'codex', seven_day: week(0.2) }),
        acct({ name: 'codex:ai5@x.io', group: 'codex', type: 'codex', seven_day: week(0.3) }),
      ]),
      {},
      T0,
    );
    const by = Object.fromEntries(s.accounts.map((a) => [a.key, a]));
    expect(by['claude|claude:ai1@x.io']).toMatchObject({
      label: 'ai1',
      tier: 'claude-max-5x',
      weight: 0.25,
      utilization: 0.5,
    });
    expect(by['claude|claude:ai2@x.io']).toMatchObject({ tier: 'claude-max-20x', weight: 1 });
    expect(by['codex|codex:ai1@x.io']).toMatchObject({ tier: 'chatgpt-pro-200', weight: 0.4 });
    expect(by['codex|codex:ai5@x.io']).toMatchObject({ tier: 'chatgpt-pro-500', weight: 1 });
  });

  it('counts an untiered Claude account as Max x20 (flagged) and leaves an untiered Codex account unweighted', () => {
    const s = sampleFromStatus(
      status([
        acct({ name: 'claude:z9', group: 'claude', seven_day: week(0.1) }),
        acct({ name: 'codex:z9', group: 'codex', type: 'codex', seven_day: week(0.1) }),
      ]),
      {},
      T0,
    );
    expect(s.accounts[0]).toMatchObject({ weight: 1, tierAssumed: true });
    expect(s.accounts[1].weight).toBeNull();
  });

  it('reads llmux token counters for every group, including an API-key pool without plan windows', () => {
    const s = sampleFromStatus(
      status([
        acct({
          name: 'grok:k1',
          group: 'grok',
          type: 'grok',
          totals: { requests: 3, input_tokens: 1000, output_tokens: 200 },
        }),
      ]),
      {},
      T0,
    );
    expect(s.accounts[0]).toMatchObject({ group: 'grok', weight: null, tokens: 1200 });
    expect(s.accounts[0].utilization).toBeUndefined();
  });
});

function sample(at: number, rows: Array<Partial<BurnSample['accounts'][number]> & { key: string }>): BurnSample {
  return {
    at,
    accounts: rows.map((r) => ({
      group: r.key.split('|')[0],
      label: r.key.split('|')[1],
      weight: 1,
      ...r,
    })),
  };
}

describe('measureBurn', () => {
  it('turns utilization rises into plan-weighted account-equivalents per hour, per group', () => {
    const a = sample(T0, [
      { key: 'claude|a', weight: 1, utilization: 0.1, resetsAt: T0_S + 86400, tokens: 1000 },
      { key: 'claude|b', weight: 0.25, utilization: 0.2, resetsAt: T0_S + 86400 },
      { key: 'codex|c', weight: 0.4, utilization: 0.5, resetsAt: T0_S + 86400 },
    ]);
    const b = sample(T0 + 2 * HOUR_MS, [
      { key: 'claude|a', weight: 1, utilization: 0.3, resetsAt: T0_S + 86400, tokens: 5000 },
      { key: 'claude|b', weight: 0.25, utilization: 0.6, resetsAt: T0_S + 86400 },
      { key: 'codex|c', weight: 0.4, utilization: 0.5, resetsAt: T0_S + 86400 },
    ]);
    const m = measureBurn(a, b);
    expect(m.hours).toBe(2);
    const claude = m.groups.find((g) => g.group === 'claude');
    // (1 × 0.2 + 0.25 × 0.4) / 2 h = 0.15 per hour
    expect(claude?.unitsPerHour).toBeCloseTo(0.15, 6);
    expect(claude?.tokensPerHour).toBe(2000);
    expect(claude?.measured).toBe(2);
    expect(m.groups.find((g) => g.group === 'codex')?.unitsPerHour).toBe(0);
  });

  it('counts the whole new utilization when the weekly window reset in between', () => {
    const a = sample(T0, [{ key: 'claude|a', utilization: 0.95, resetsAt: T0_S + 600 }]);
    const b = sample(T0 + HOUR_MS, [{ key: 'claude|a', utilization: 0.05, resetsAt: T0_S + 600 + 7 * 86400 }]);
    const g = measureBurn(a, b).groups[0];
    expect(g.accounts[0]).toMatchObject({ used: 0.05, reset: true });
    expect(g.unitsPerHour).toBeCloseTo(0.05, 9);
  });

  it('does not count a window llmux has not re-read since it reset (review #1: phantom burn)', () => {
    // The reset passed at T0+30m; at T0+1h llmux still reports the old 90%.
    const a = sample(T0, [{ key: 'claude|a', utilization: 0.88, resetsAt: T0_S + 1800 }]);
    const b = sample(T0 + HOUR_MS, [{ key: 'claude|a', utilization: 0.9, resetsAt: T0_S + 1800 }]);
    const g = measureBurn(a, b).groups[0];
    expect(g.accounts[0].used).toBeUndefined();
    expect(g.unitsPerHour).toBeUndefined();
    // Nor from a baseline that was already stale: what it says belongs to an ended window.
    const c = sample(T0 + 2 * HOUR_MS, [{ key: 'claude|a', utilization: 0.3, resetsAt: T0_S + 1800 + 7 * 86400 }]);
    expect(measureBurn(b, c).groups[0].accounts[0].used).toBeUndefined();
  });

  it('never reads a utilization drop without a reset as negative use', () => {
    const a = sample(T0, [{ key: 'claude|a', utilization: 0.5, resetsAt: T0_S + 86400 }]);
    const b = sample(T0 + HOUR_MS, [{ key: 'claude|a', utilization: 0.49, resetsAt: T0_S + 86400 }]);
    expect(measureBurn(a, b).groups[0].unitsPerHour).toBe(0);
  });

  it('counts a counter that went down (llmux restarted) as its new value', () => {
    const a = sample(T0, [{ key: 'grok|k', weight: null, tokens: 9000 }]);
    const b = sample(T0 + HOUR_MS, [{ key: 'grok|k', weight: null, tokens: 300 }]);
    const g = measureBurn(a, b).groups[0];
    expect(g.tokensPerHour).toBe(300);
    expect(g.unitsPerHour).toBeUndefined();
  });

  it('does not measure an account seen in only one reading', () => {
    const a = sample(T0, [{ key: 'claude|a', utilization: 0.1 }]);
    const b = sample(T0 + HOUR_MS, [
      { key: 'claude|a', utilization: 0.2 },
      { key: 'claude|new', utilization: 0.9 },
    ]);
    const g = measureBurn(a, b).groups[0];
    expect(g.accounts).toHaveLength(1);
    expect(g.unitsPerHour).toBeCloseTo(0.1, 9);
  });
});

describe('pickBaseline', () => {
  it('takes the reading closest to an hour old, within 15 minutes to 3 hours', () => {
    const now = T0 + 10 * HOUR_MS;
    const at = (h: number) => sample(now - h * HOUR_MS, []);
    expect(pickBaseline([at(0.1), at(0.8), at(1.3), at(4)], now)?.at).toBe(now - 0.8 * HOUR_MS);
    expect(pickBaseline([at(0.1), at(4)], now)).toBeUndefined();
  });
});

describe('forecastEmpty', () => {
  it('is the remaining divided by the pace when nothing comes back', () => {
    expect(forecastEmpty(1, 0.5, [], T0_S)).toBe(T0_S + 2 * 3600);
  });

  it('adds a planned return when it comes before the remaining runs out', () => {
    // 1 left at 0.5/h; at +1h (0.5 left) a reset gives back 1 → 1.5 left at +1h → empty at +4h.
    expect(forecastEmpty(1, 0.5, [{ at: T0_S + 3600, gain: 1 }], T0_S)).toBe(T0_S + 4 * 3600);
  });

  it('ignores a return that comes after the remaining already ran out', () => {
    expect(forecastEmpty(1, 1, [{ at: T0_S + 3 * 3600, gain: 5 }], T0_S)).toBe(T0_S + 3600);
  });

  it('a pool emptied only by a block that lifts within the grace is not empty now (review #6)', () => {
    // A 5-minute cooldown on every account: back to 2 at +5m, then 0.5/h → empty at +5m +4h.
    expect(forecastEmpty(0, 0.5, [{ at: T0_S + 300, gain: 2 }], T0_S, undefined, 900)).toBe(T0_S + 300 + 4 * 3600);
    // A block that lasts longer than the grace: empty now.
    expect(forecastEmpty(0, 0.5, [{ at: T0_S + 3600, gain: 2 }], T0_S, undefined, 900)).toBe(T0_S);
  });

  it('spends between two short-block returns instead of adding them up front (review round 3)', () => {
    // Back 0.5 at +5m and 0.5 at +10m, 1/h: 0.5 − 5m of use + 0.5 at +10m = 0.9167 → empty 55m later (+65m).
    expect(
      forecastEmpty(
        0,
        1,
        [
          { at: T0_S + 300, gain: 0.5 },
          { at: T0_S + 600, gain: 0.5 },
        ],
        T0_S,
        undefined,
        900,
      ),
    ).toBeCloseTo(T0_S + 3900, 6);
  });

  it('is now when nothing is left, and undefined at zero pace or beyond the horizon', () => {
    expect(forecastEmpty(0, 0, [], T0_S)).toBe(T0_S);
    expect(forecastEmpty(1, 0, [], T0_S)).toBeUndefined();
    expect(forecastEmpty(100, 0.1, [], T0_S)).toBeUndefined();
  });
});

describe('forecastGroup / runsOutWithin', () => {
  const view = (now: number, events: CapacityGroupView['events'] = []): CapacityGroupView =>
    ({
      group: 'claude',
      label: 'Claude',
      accountCount: 3,
      countedAccounts: 3,
      total: 3,
      now,
      week: now,
      excluded: { unknownTier: 0, held: 0, noMeasure: 0 },
      tierAssumed: 0,
      estimated: 0,
      state: 'ok',
      events,
      units: [],
    }) as CapacityGroupView;

  it('alerts when the pace empties the group within the threshold, not when it does not', () => {
    const soon = forecastGroup(view(0.5), 0.2, T0_S); // 2.5 h
    expect(runsOutWithin(soon, T0_S, 3)).toBe(true);
    const later = forecastGroup(view(1), 0.2, T0_S); // 5 h
    expect(runsOutWithin(later, T0_S, 3)).toBe(false);
  });

  it("credits the capacity view's planned returns and names the next one", () => {
    const f = forecastGroup(
      view(0.5, [{ account: 'ai3', cause: '7d', at: T0_S + 3600, dNow: 1, dWeek: 1 }]),
      0.2,
      T0_S,
    );
    // 0.5 at 0.2/h → +1h: 0.3 left + 1 = 1.3 → empty 6.5 h later = +7.5 h.
    expect(f.emptyAt).toBeCloseTo(T0_S + 7.5 * 3600, 6);
    expect(f.nextReturn).toEqual({ account: 'ai3', at: T0_S + 3600, gain: 1 });
    expect(runsOutWithin(f, T0_S, 3)).toBe(false);
  });

  it('an already empty group runs out now', () => {
    const f = forecastGroup(view(0), 0, T0_S);
    expect(f.emptyAt).toBe(T0_S);
    expect(runsOutWithin(f, T0_S, 3)).toBe(true);
  });
});
