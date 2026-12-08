import { describe, expect, it } from 'vitest';
import type { MetricsEvent } from '../../metrics/types';
import { groupOfModelName, topSessionsByTokens } from '../top-sessions';

const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);
const MIN = 60_000;

let seq = 0;
function turn(
  at: number,
  sessionKey: string,
  meta: Record<string, unknown>,
  user = { id: 'U1', name: 'zhuge' },
): MetricsEvent {
  seq += 1;
  return {
    id: `e${seq}`,
    timestamp: at,
    eventType: 'token_usage',
    userId: user.id,
    userName: user.name,
    sessionKey,
    metadata: { sessionKey, ...meta },
  };
}
const usage = (input: number, output = 0, cacheRead = 0, cacheCreate = 0, costUsd = 0) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: cacheRead,
  cacheCreationInputTokens: cacheCreate,
  costUsd,
});

describe('topSessionsByTokens', () => {
  it('ranks sessions by every token they spent in the window (input, output, cache read, cache write)', () => {
    const events = [
      turn(NOW - 10 * MIN, 'C1:t1', {
        model: 'claude-opus-5-5',
        conversationId: 'conv-1',
        ...usage(100, 50, 1000, 10, 1.5),
      }),
      turn(NOW - 20 * MIN, 'C1:t1', { model: 'claude-opus-5-5', ...usage(100, 0, 0, 0, 0.5) }),
      turn(NOW - 30 * MIN, 'C2:t2', { model: 'claude-opus-5-5', ...usage(5000) }, { id: 'U2', name: 'saul' }),
      turn(NOW - 40 * MIN, 'C3:t3', { model: 'claude-opus-5-5', ...usage(10) }),
      turn(NOW - 50 * MIN, 'C4:t4', { model: 'claude-opus-5-5', ...usage(20) }),
      // Outside the hour.
      turn(NOW - 70 * MIN, 'C5:t5', { model: 'claude-opus-5-5', ...usage(999_999) }),
    ];
    const top = topSessionsByTokens(events, { sinceMs: NOW - 60 * MIN, untilMs: NOW });
    expect(top.map((r) => r.sessionKey)).toEqual(['C2:t2', 'C1:t1', 'C4:t4']);
    expect(top[0]).toMatchObject({ ownerId: 'U2', ownerName: 'saul', tokens: 5000, turns: 1 });
    expect(top[1]).toMatchObject({ tokens: 1260, turns: 2, conversationId: 'conv-1' });
    expect(top[1].costUsd).toBeCloseTo(2, 9);
  });

  it("with a group, counts only that group's models (the per-model breakdown first)", () => {
    const events = [
      turn(NOW - 5 * MIN, 'mixed', {
        model: 'claude-opus-5-5',
        ...usage(9000),
        modelBreakdown: { 'claude-opus-5-5': usage(100), 'gpt-5.5-codex': usage(8900) },
      }),
      turn(NOW - 5 * MIN, 'claude-only', { model: 'claude-sonnet-5', ...usage(500) }),
    ];
    const groupOf = groupOfModelName;
    const claude = topSessionsByTokens(events, { sinceMs: NOW - 60 * MIN, untilMs: NOW, group: 'claude', groupOf });
    expect(claude.map((r) => [r.sessionKey, r.tokens])).toEqual([
      ['claude-only', 500],
      ['mixed', 100],
    ]);
    const codex = topSessionsByTokens(events, { sinceMs: NOW - 60 * MIN, untilMs: NOW, group: 'codex', groupOf });
    expect(codex.map((r) => [r.sessionKey, r.tokens, r.models])).toEqual([['mixed', 8900, ['gpt-5.5-codex']]]);
  });

  it('ignores other events and turns with no session', () => {
    const other: MetricsEvent = { ...turn(NOW, 'x', usage(5)), eventType: 'turn_used' };
    const noKey: MetricsEvent = { ...turn(NOW, 'y', usage(5)), sessionKey: undefined, metadata: usage(5) };
    expect(topSessionsByTokens([other, noKey], { sinceMs: 0, untilMs: NOW })).toEqual([]);
  });
});

describe('groupOfModelName', () => {
  it('places model families', () => {
    expect(groupOfModelName('claude-opus-5-5[1m]')).toBe('claude');
    expect(groupOfModelName('fable')).toBe('claude');
    expect(groupOfModelName('gpt-5.5-codex')).toBe('codex');
    expect(groupOfModelName('o3')).toBe('codex');
    expect(groupOfModelName('grok-4.5')).toBe('grok');
    expect(groupOfModelName('unknown')).toBeUndefined();
  });
});
