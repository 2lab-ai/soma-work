import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TIMING } from '../agent';
import { RECONNECT_INITIAL_MS, RECONNECT_MAX_MS, reconnectDelay, refusedByMainHost } from '../backoff';

describe('reconnect back-off', () => {
  it('starts at one second and caps at sixty', () => {
    expect(RECONNECT_INITIAL_MS).toBe(1_000);
    expect(RECONNECT_MAX_MS).toBe(60_000);
  });

  it('… but looks every half second for the first ten minutes after an accepted connection was lost', () => {
    expect(DEFAULT_AGENT_TIMING).toMatchObject({ reconnectSoonMs: 600_000, reconnectSoonStepMs: 500 });
  });

  it('doubles per attempt up to the cap (with the jitter at its top)', () => {
    const top = () => 1;
    const delays = Array.from({ length: 9 }, (_, attempt) => reconnectDelay(attempt, { random: top }));
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  it('jitters each delay within its upper half, never below half and never above the cap', () => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 2 ** attempt);
      expect(reconnectDelay(attempt, { random: () => 0 })).toBe(ceiling / 2);
      for (let i = 0; i < 50; i += 1) {
        const delay = reconnectDelay(attempt);
        expect(delay).toBeGreaterThanOrEqual(ceiling / 2);
        expect(delay).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('spreads many nodes reconnecting at once (not one shared instant)', () => {
    const delays = new Set(Array.from({ length: 50 }, () => reconnectDelay(3)));
    expect(delays.size).toBeGreaterThan(10);
  });

  // Bot review of #1768 at 5a08289f.
  it('a refusal is the main host’s own answer, not that of a proxy whose main host is away', () => {
    const refused = (status: number) => refusedByMainHost(`Unexpected server response: ${status}`);
    expect([400, 401, 403, 404, 426, 429, 503].filter((status) => !refused(status))).toEqual([]);
    expect([500, 502, 504, 520, 521, 522, 523, 524, 530].filter(refused)).toEqual([]);
    expect(['connect ECONNREFUSED 127.0.0.1:4040', 'socket hang up', ''].filter(refusedByMainHost)).toEqual([]);
  });

  it('honours other bounds, and an attempt count far past the cap', () => {
    expect(reconnectDelay(0, { initialMs: 50, maxMs: 400, random: () => 1 })).toBe(50);
    expect(reconnectDelay(4, { initialMs: 50, maxMs: 400, random: () => 1 })).toBe(400);
    expect(reconnectDelay(5_000, { random: () => 1 })).toBe(60_000);
  });
});
