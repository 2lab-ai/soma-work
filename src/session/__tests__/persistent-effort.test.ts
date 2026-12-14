import { describe, expect, it } from 'vitest';
import {
  MENU_LESS_EFFORTS,
  PERSISTENT_EFFORT,
  PERSISTENT_OFF_NOTICE,
  persistentDeadline,
  persistentModeBlock,
  persistentTurnNotice,
  sanitizePersistentNotice,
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

// Round 1 of review (#1661): the block rides the turn's user message, which the SDK keeps in the conversation and
// replays. So it is sent the way Codex's world state sends it — when it is not in this conversation yet, or its
// deadline moved (every 12 h) — and a short note takes it back when the session leaves persistent mode.
describe('persistentTurnNotice — when the block is sent, and when it is taken back', () => {
  const NOW = Date.parse('2026-12-14T13:54:00Z');
  const LATER_SAME_WINDOW = Date.parse('2026-12-14T20:00:00Z');
  const NEXT_WINDOW = Date.parse('2026-12-15T00:30:00Z');
  const conversation = { sessionId: 'sdk-1', epoch: 0, rewound: false };
  const marked = { deadline: '2026-12-15 12:00:00 UTC', sessionId: 'sdk-1', epoch: 0 };

  it('the first persistent turn of a conversation sends the block and marks it', () => {
    const r = persistentTurnNotice({ mode: 'emulated', mark: undefined, ...conversation, nowMs: NOW });
    expect(r.tail).toBe(persistentModeBlock(NOW));
    expect(r.mark).toEqual({ deadline: '2026-12-15 12:00:00 UTC' });
  });

  it('a later turn of the same conversation and window sends nothing (the block is in its history)', () => {
    const r = persistentTurnNotice({ mode: 'emulated', mark: marked, ...conversation, nowMs: LATER_SAME_WINDOW });
    expect(r.tail).toBeUndefined();
    expect(r.mark).toBe('unchanged');
  });

  it('a new window renews the deadline: the block again, with the new deadline', () => {
    const r = persistentTurnNotice({ mode: 'emulated', mark: marked, ...conversation, nowMs: NEXT_WINDOW });
    expect(r.tail).toContain('The task deadline is 2026-12-16 00:00:00 UTC.');
    expect(r.mark).toEqual({ deadline: '2026-12-16 00:00:00 UTC' });
  });

  it('a compaction, a rollback or a new conversation may have dropped it: the block again', () => {
    for (const changed of [
      { ...conversation, epoch: 1 },
      { ...conversation, rewound: true },
      { ...conversation, sessionId: 'sdk-2' },
      { ...conversation, sessionId: undefined },
    ]) {
      const r = persistentTurnNotice({ mode: 'emulated', mark: marked, ...changed, nowMs: LATER_SAME_WINDOW });
      expect(r.tail, JSON.stringify(changed)).toBe(persistentModeBlock(LATER_SAME_WINDOW));
    }
  });

  it('leaving persistent mode takes the block back once, then says nothing', () => {
    const r = persistentTurnNotice({ mode: 'off', mark: marked, ...conversation, nowMs: LATER_SAME_WINDOW });
    expect(r.tail).toBe(PERSISTENT_OFF_NOTICE);
    expect(r.tail).toContain('no longer apply');
    // Kept as "taken back" for this conversation: a later rollback or compaction may drop the note.
    expect(r.mark).toEqual({});
    const retracted = { sessionId: 'sdk-1', epoch: 0 };
    const after = persistentTurnNotice({ mode: 'off', mark: retracted, ...conversation, nowMs: LATER_SAME_WINDOW });
    expect(after).toEqual({ mark: 'unchanged' });
  });

  // Review round 2 of #1661: a rollback or a compaction leaves unknown what survived — never proof the block is gone.
  it('a rollback or compaction while the block is in force still takes it back', () => {
    for (const changed of [
      { ...conversation, rewound: true },
      { ...conversation, epoch: 1 },
    ]) {
      const r = persistentTurnNotice({ mode: 'off', mark: marked, ...changed, nowMs: LATER_SAME_WINDOW });
      expect(r.tail, JSON.stringify(changed)).toBe(PERSISTENT_OFF_NOTICE);
    }
  });

  it('a rollback or compaction after the block was taken back says so again (the note may be the part cut away)', () => {
    const retracted = { sessionId: 'sdk-1', epoch: 0 };
    for (const changed of [
      { ...conversation, rewound: true },
      { ...conversation, epoch: 1 },
    ]) {
      const r = persistentTurnNotice({ mode: 'off', mark: retracted, ...changed, nowMs: LATER_SAME_WINDOW });
      expect(r.tail, JSON.stringify(changed)).toBe(PERSISTENT_OFF_NOTICE);
      expect(r.mark).toEqual({});
    }
  });

  it('a block another conversation got is not taken back here — the mark is only dropped', () => {
    const r = persistentTurnNotice({
      mode: 'off',
      mark: marked,
      ...conversation,
      sessionId: 'sdk-2',
      nowMs: LATER_SAME_WINDOW,
    });
    expect(r.tail).toBeUndefined();
    expect(r.mark).toBeNull();
  });

  it("Codex's own mode sends nothing and keeps the mark — a later switch off still takes our block back", () => {
    expect(persistentTurnNotice({ mode: 'native', mark: marked, ...conversation, nowMs: NOW })).toEqual({
      mark: 'unchanged',
    });
    expect(persistentTurnNotice({ mode: 'native', mark: undefined, ...conversation, nowMs: NOW })).toEqual({
      mark: 'unchanged',
    });
    // A new conversation holds nothing of the old one.
    expect(
      persistentTurnNotice({ mode: 'native', mark: marked, ...conversation, sessionId: 'sdk-2', nowMs: NOW }),
    ).toEqual({ mark: null });
  });

  it('a taken-back conversation that goes persistent again gets the block again', () => {
    const r = persistentTurnNotice({
      mode: 'emulated',
      mark: { sessionId: 'sdk-1', epoch: 0 },
      ...conversation,
      nowMs: LATER_SAME_WINDOW,
    });
    expect(r.tail).toBe(persistentModeBlock(LATER_SAME_WINDOW));
  });

  // Review round 4 of #1661: a rollback or compaction on a Codex-mode turn (which sends nothing) leaves it unknown
  // what the conversation holds — the mark goes stale, and the next off or emulated turn says its piece again.
  it('a Codex-mode turn after a rollback or compaction marks the notice stale; the next off turn takes the block back', () => {
    const retracted = { sessionId: 'sdk-1', epoch: 0 };
    const r = persistentTurnNotice({ mode: 'native', mark: retracted, ...conversation, rewound: true, nowMs: NOW });
    expect(r).toEqual({ mark: { stale: true } });
    const stale = { sessionId: 'sdk-1', epoch: 0, stale: true };
    const off = persistentTurnNotice({ mode: 'off', mark: stale, ...conversation, nowMs: NOW });
    expect(off).toEqual({ tail: PERSISTENT_OFF_NOTICE, mark: {} });
    const on = persistentTurnNotice({
      mode: 'emulated',
      mark: { ...marked, stale: true },
      ...conversation,
      nowMs: NOW,
    });
    expect(on.tail).toBe(persistentModeBlock(NOW));
    // Intact, a Codex-mode turn keeps the mark as it is.
    expect(persistentTurnNotice({ mode: 'native', mark: retracted, ...conversation, nowMs: NOW })).toEqual({
      mark: 'unchanged',
    });
  });
});

describe('sanitizePersistentNotice — a saved mark on load', () => {
  it('keeps the block in force, the taken-back and the stale forms', () => {
    expect(sanitizePersistentNotice({ deadline: 'D', sessionId: 's', epoch: 1 })).toEqual({
      deadline: 'D',
      sessionId: 's',
      epoch: 1,
    });
    expect(sanitizePersistentNotice({ sessionId: 's', epoch: 1 })).toEqual({ sessionId: 's', epoch: 1 });
    expect(sanitizePersistentNotice({ sessionId: 's', epoch: 1, stale: true })).toEqual({
      sessionId: 's',
      epoch: 1,
      stale: true,
    });
  });

  it('a damaged deadline in a known conversation is restored as stale — the block may be in it (review round 4)', () => {
    expect(sanitizePersistentNotice({ deadline: 5, sessionId: 's', epoch: 1 })).toEqual({
      sessionId: 's',
      epoch: 1,
      stale: true,
    });
  });

  it('no conversation to tie it to: dropped', () => {
    expect(sanitizePersistentNotice({ deadline: 'D', epoch: 1 })).toBeUndefined();
    expect(sanitizePersistentNotice('junk')).toBeUndefined();
    expect(sanitizePersistentNotice(null)).toBeUndefined();
  });
});
