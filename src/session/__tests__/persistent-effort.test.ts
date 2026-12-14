import { describe, expect, it } from 'vitest';
import {
  MENU_LESS_EFFORTS,
  PERSISTENT_EFFORT,
  persistentDeadline,
  persistentModeBlock,
  withPersistent,
} from '../persistent-effort';

// Persistent is selectable on every model (2026-12-14): GPT-6.3 runs Codex's own mode through llmux (#349), every
// other model runs its strongest level with Codex's per-turn persistent instructions in the turn's system prompt.
describe('persistent effort — every model runs it', () => {
  it('adds persistent to a model menu, last, without duplicating it', () => {
    expect(withPersistent(['low', 'medium', 'high', 'xhigh', 'max'])).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      PERSISTENT_EFFORT,
    ]);
    expect(withPersistent(['low', 'medium', 'high', 'xhigh'])).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'persistent',
    ]);
    expect(withPersistent(['low', 'max', 'ultra', 'persistent'])).toEqual(['low', 'max', 'ultra', 'persistent']);
  });

  it('a model without a catalog menu runs the SDK levels and persistent — never ultra', () => {
    expect([...MENU_LESS_EFFORTS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
    expect(MENU_LESS_EFFORTS).not.toContain('ultra');
  });
});

describe('persistentDeadline — the Codex budget (24 h, renewed every 12 h), as llmux computes it', () => {
  const at = (iso: string) => Date.parse(iso);

  it('is 24 h after the start of the current 12-hour UTC window', () => {
    expect(persistentDeadline(at('2026-12-14T11:41:21Z'))).toBe('2026-12-15 00:00:00 UTC');
    expect(persistentDeadline(at('2026-12-14T12:00:00Z'))).toBe('2026-12-15 12:00:00 UTC');
    expect(persistentDeadline(at('2026-12-14T23:59:59Z'))).toBe('2026-12-15 12:00:00 UTC');
    expect(persistentDeadline(at('2026-12-31T13:05:00Z'))).toBe('2027-01-01 12:00:00 UTC');
  });

  it('is always 12–24 h away', () => {
    for (const iso of [
      '2026-12-14T00:00:00Z',
      '2026-12-14T06:30:00Z',
      '2026-12-14T11:59:59Z',
      '2026-12-14T18:00:00Z',
    ]) {
      const now = at(iso);
      const deadline = Date.parse(persistentDeadline(now).replace(' UTC', 'Z').replace(' ', 'T'));
      const hours = (deadline - now) / 3_600_000;
      expect(hours, iso).toBeGreaterThan(12);
      expect(hours, iso).toBeLessThanOrEqual(24);
    }
  });
});

describe('persistentModeBlock — what a non-Codex model is told', () => {
  const block = persistentModeBlock(Date.parse('2026-12-14T13:54:00Z'));

  it("carries Codex's persistent turn instructions and the deadline", () => {
    expect(block.startsWith('<persistent_mode>')).toBe(true);
    expect(block.endsWith('</persistent_mode>')).toBe(true);
    expect(block).toContain('Be extremely persistent. Use your 24-hour time budget fully');
    expect(block).toContain('“keep going.”');
    expect(block).toContain('`date -u`');
    expect(block).toContain('The task deadline is 2026-12-15 12:00:00 UTC.');
  });

  it('changes only when the 12-hour window does (the cached prompt prefix before it stays)', () => {
    expect(persistentModeBlock(Date.parse('2026-12-14T12:00:00Z'))).toBe(block);
    expect(persistentModeBlock(Date.parse('2026-12-15T00:00:00Z'))).not.toBe(block);
  });
});
