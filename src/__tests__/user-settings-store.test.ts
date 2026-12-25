// resolveThemeInput is an instance method on UserSettingsStore.
// We can instantiate a throwaway store pointed at a temp dir to test it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelCatalog } from '../model-catalog';
import {
  AVAILABLE_MODELS,
  COMPACT_THRESHOLD_MAX,
  COMPACT_THRESHOLD_MIN,
  coerceToAvailableModel,
  DEFAULT_COMPACT_THRESHOLD,
  DEFAULT_MODEL,
  GOAL_MAX_CONTINUATIONS_MAX,
  GOAL_MAX_CONTINUATIONS_MIN,
  MODEL_ALIASES,
  migrateLegacyTheme,
  UserSettingsStore,
  validateCompactThreshold,
  validateGoalMaxContinuations,
} from '../user-settings-store';

function makeStore(): UserSettingsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-test-'));
  return new UserSettingsStore(dir);
}

describe('Slack display-name identity (cross-user skill resolution)', () => {
  it('stores slackDisplayName + exposes it via getAllUsers', () => {
    const s = makeStore();
    s.setUserSlackDisplayName('U094E5L4A15', 'Z');
    const rec = s.getAllUsers().find((u) => u.userId === 'U094E5L4A15');
    expect(rec?.slackDisplayName).toBe('Z');
    expect(typeof rec?.slackIdentitySyncedAt).toBe('number');
  });

  it('shouldRefreshSlackIdentity: true when never synced, false right after a sync', () => {
    const s = makeStore();
    expect(s.shouldRefreshSlackIdentity('U1', 1000)).toBe(true); // never synced
    s.setUserSlackDisplayName('U1', 'Z');
    expect(s.shouldRefreshSlackIdentity('U1', 60_000)).toBe(false); // just synced
  });

  it('shouldRefreshSlackIdentity: true once the TTL has elapsed', () => {
    const s = makeStore();
    s.setUserSlackDisplayName('U1', 'Z');
    expect(s.shouldRefreshSlackIdentity('U1', -1)).toBe(true); // negative ttl ⇒ always stale
  });
});

// Incident 2026-11-13: a user moved their Slack account to a new address; the
// email stored on their first turn kept the old one forever, so a new account
// that took the old address signed in to the dashboard as them.
describe('syncSlackAccountEmail (email follows the Slack account)', () => {
  /** A store whose file already holds `records` — e.g. one written before email tracking existed. */
  function makeStoreWith(records: Record<string, object>): UserSettingsStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-test-'));
    fs.writeFileSync(path.join(dir, 'user-settings.json'), JSON.stringify(records));
    return new UserSettingsStore(dir);
  }

  it('follows every Slack email change while the stored email is the Slack copy', () => {
    const s = makeStore();
    s.setUserEmail('U1', 'old@x.com', 'slack'); // first turn: copied from Slack
    s.syncSlackAccountEmail('U1', 'old@x.com');
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('new@x.com');
    s.syncSlackAccountEmail('U1', 'newer@x.com');
    expect(s.getUserEmail('U1')).toBe('newer@x.com');
  });

  it('a Slack copy whose first sync never ran still follows the next Slack address', () => {
    const s = makeStore();
    s.setUserEmail('U1', 'old@x.com', 'slack'); // copied, then the process stopped before the sync
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('new@x.com');
    s.syncSlackAccountEmail('U1', 'newer@x.com');
    expect(s.getUserEmail('U1')).toBe('newer@x.com');
  });

  it('keeps a self-set email (`set email`) when the Slack email changes', () => {
    const s = makeStore();
    s.setUserEmail('U1', 'old@x.com', 'slack');
    s.syncSlackAccountEmail('U1', 'old@x.com');
    s.setUserEmail('U1', 'me@other.com'); // the user chose another commit identity
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('me@other.com');
  });

  it('saving the shown address again is a choice too — it stops following', () => {
    const s = makeStore();
    s.setUserEmail('U1', 'old@x.com', 'slack');
    s.syncSlackAccountEmail('U1', 'old@x.com');
    s.setUserEmail('U1', 'old@x.com'); // the user saved the same address on purpose
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('old@x.com');
  });

  it('a self-set email stays even after Slack passes through the same address', () => {
    const s = makeStore();
    s.setUserEmail('U1', 'work@x.com', 'slack');
    s.syncSlackAccountEmail('U1', 'work@x.com');
    s.setUserEmail('U1', 'personal@x.com'); // the user chose it
    s.syncSlackAccountEmail('U1', 'personal@x.com'); // Slack happens to match it
    s.syncSlackAccountEmail('U1', 'other@x.com');
    expect(s.getUserEmail('U1')).toBe('personal@x.com');
  });

  it('a choice made before the first Slack sync is never taken for the Slack copy', () => {
    const s = makeStore();
    s.setUserEmail('U1', 'cur@x.com'); // chosen on the dashboard; equals the Slack address
    s.syncSlackAccountEmail('U1', 'cur@x.com');
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('cur@x.com');
  });

  it('a record from before tracking whose email differs is never overwritten', () => {
    const s = makeStoreWith({ U1: { userId: 'U1', accepted: true, email: 'chosen@other.com' } });
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('chosen@other.com');
    s.syncSlackAccountEmail('U1', 'k2@x.com');
    expect(s.getUserEmail('U1')).toBe('chosen@other.com');
    // Slack later passing through the same address does not make it the Slack copy.
    s.syncSlackAccountEmail('U1', 'chosen@other.com');
    s.syncSlackAccountEmail('U1', 'k3@x.com');
    expect(s.getUserEmail('U1')).toBe('chosen@other.com');
  });

  it('a record from before tracking whose email equals the Slack email follows from then on', () => {
    const s = makeStoreWith({ U1: { userId: 'U1', accepted: true, email: 'new@x.com' } });
    s.syncSlackAccountEmail('U1', 'new@x.com');
    s.syncSlackAccountEmail('U1', 'k2@x.com');
    expect(s.getUserEmail('U1')).toBe('k2@x.com');
  });

  it('compares case-insensitively when deciding a record from before tracking is the Slack copy', () => {
    const s = makeStoreWith({ U1: { userId: 'U1', accepted: true, email: 'OLD@x.com' } });
    s.syncSlackAccountEmail('U1', 'old@x.com');
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('new@x.com');
  });

  it.each([undefined, '', '   '])('no Slack email (%j: missing scope, failed fetch) changes nothing', (slackEmail) => {
    const s = makeStore();
    s.setUserEmail('U1', 'old@x.com', 'slack');
    s.syncSlackAccountEmail('U1', 'old@x.com');
    s.syncSlackAccountEmail('U1', slackEmail);
    expect(s.getUserEmail('U1')).toBe('old@x.com');
    s.syncSlackAccountEmail('U1', 'new@x.com');
    expect(s.getUserEmail('U1')).toBe('new@x.com');
  });

  it('an unknown user is left alone (the first-turn copy creates the record)', () => {
    const s = makeStore();
    s.syncSlackAccountEmail('U_NEW', 'new@x.com');
    expect(s.getUserSettings('U_NEW')).toBeUndefined();
  });
});

// Issue #656 — 1M context variants + allow-list regression guards.
//
// The killshot that felled PR #652 was a silent shrinking of the user-facing
// allow-list: 6 → 4 entries, deleting `claude-sonnet-4-6`,
// `claude-sonnet-4-5-*`, `claude-opus-4-5-*`, and `claude-haiku-4-5-*`. These
// tests assert the **exact** expected arrays/records, not just the length,
// so any future silent removal is caught immediately.
//
// The one sanctioned way out of the list is an OWNER-ORDERED retirement,
// recorded here by id, date and reason — never by quietly editing the array.
const DELIBERATELY_RETIRED_MODELS = [
  {
    id: 'gpt-5.5',
    retiredOn: '2026-11-19',
    // Owner instruction ("gpt-5.5 지워"). The ChatGPT-account Codex backend
    // has rejected it since 2026-10-14 — llmux probe 2026-11-18 returned 400
    // "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT
    // account." (https://github.com/2lab-ai/llmux/issues/309).
    removedAliases: ['gpt5.5'],
  },
] as const;

describe('Issue #656 — AVAILABLE_MODELS + MODEL_ALIASES (exact-set guards)', () => {
  it('AVAILABLE_MODELS preserves every historical entry in the expected order', () => {
    // Fable 5 (2026-06-09) leads as the flagship; Opus 5 (2026-08-26) heads the
    // opus tier so substring matchers see it before 4.8/4.7. The `[1m]` block
    // now carries the literal `claude-fable-5[1m]` and `gpt-5.6-sol[1m]` — the
    // suffix is what makes Claude Code's own accounting use a 1M denominator,
    // which the 750k/600k auto-compact defaults depend on. `grok-4.6` is
    // declared statically so a cold start with no llmux catalog snapshot can
    // still select it. `gpt-6-astra` and its `[1m]` opt-in variant (2026-09-07)
    // are appended after the gpt-5.6 tiers — selectable, but NOT the default.
    // `gpt-6.1-sol` and its `[1m]` variant (2026-10-14) follow astra — the
    // `sol` shorthand target, still NOT the default. Fable 5.2 (2026-11-10)
    // leads both claude blocks as the newest fable; `gpt-6.1-terra` and its
    // `[1m]` variant (2026-11-10, the `terra` shorthand target) follow sol.
    // Sonnet 5.5 / Haiku 5.5 (bare + `[1m]`) and gpt-6-luna (+ `[1m]`) join
    // on 2026-11-10 as the `sonnet` / `haiku` / `luna` targets (#1120).
    // gpt-6.2-sol and gpt-6.2-astra (+ `[1m]`, 2026-11-18, the new `sol` /
    // `astra` shorthand targets) follow terra. gpt-6.3-astra (+ `[1m]`,
    // 2026-12-13, the new `astra` / `gpt-6.3` target) follows them. Opus 5.6
    // and Sonnet 5.6 (2026-12-22, the new `opus` / `sonnet` targets) sit ahead
    // of their 5.5 rows; `claude-sonnet-5-6[1m]` joins the end of the claude
    // `[1m]` block.
    // Historical entries MUST survive every bump — except the owner-ordered
    // retirements in DELIBERATELY_RETIRED_MODELS (gpt-5.5, which sat between
    // `claude-haiku-5-5[1m]` and `gpt-5.6-sol`, left on 2026-11-19).
    expect([...AVAILABLE_MODELS]).toEqual([
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-fable-5',
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5-20250929',
      'claude-opus-4-5-20251101',
      'claude-haiku-4-5-20251001',
      'claude-fable-5-2[1m]',
      'claude-fable-5-1[1m]',
      'claude-fable-5[1m]',
      'claude-opus-5-6[1m]',
      'claude-opus-5-5[1m]',
      'claude-opus-5[1m]',
      'claude-opus-4-8[1m]',
      'claude-opus-4-7[1m]',
      'claude-opus-4-6[1m]',
      'claude-sonnet-4-6[1m]',
      'claude-sonnet-5-5[1m]',
      'claude-haiku-5-5[1m]',
      'claude-sonnet-5-6[1m]',
      'gpt-5.6-sol',
      'gpt-5.6-sol[1m]',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-6-astra',
      'gpt-6-astra[1m]',
      'gpt-6-luna',
      'gpt-6-luna[1m]',
      'gpt-6.1-sol',
      'gpt-6.1-sol[1m]',
      'gpt-6.1-terra',
      'gpt-6.1-terra[1m]',
      'gpt-6.2-sol',
      'gpt-6.2-sol[1m]',
      'gpt-6.2-astra',
      'gpt-6.2-astra[1m]',
      'gpt-6.3-astra',
      'gpt-6.3-astra[1m]',
      'grok-4.7',
      'grok-4.6',
    ]);
  });

  it('AVAILABLE_MODELS carries the literal claude-fable-5[1m] variant', () => {
    // Superseded 2026-08-26: the old guard FORBADE this id, on the theory that
    // the SDK `[1m]` path would inject the opus beta header for a native-1M
    // model. The live llmux probe disproved it — literal `claude-fable-5[1m]`
    // is accepted upstream AND is the only spelling for which Claude Code
    // reports contextWindow=1,000,000 (bare `fable` reports 200,000). Both
    // spellings stay selectable; the aliases point at the literal one.
    expect(AVAILABLE_MODELS as readonly string[]).toContain('claude-fable-5[1m]');
    expect(AVAILABLE_MODELS as readonly string[]).toContain('claude-fable-5');
  });

  it('records every removal as a deliberate, dated retirement (gpt-5.5, 2026-11-19)', () => {
    for (const retired of DELIBERATELY_RETIRED_MODELS) {
      expect(retired.retiredOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // Gone from selection, from the alias table, and as an alias target…
      expect(AVAILABLE_MODELS as readonly string[]).not.toContain(retired.id);
      expect(Object.values(MODEL_ALIASES)).not.toContain(retired.id);
      for (const alias of retired.removedAliases) expect(MODEL_ALIASES).not.toHaveProperty(alias);
      // …and a stored value of it lands on the default instead of surviving.
      expect(coerceToAvailableModel(retired.id)).toBe(DEFAULT_MODEL);
    }
  });

  it('MODEL_ALIASES has exactly the 53 expected key→value mappings', () => {
    // `fable` / `fable[1m]` → the newest fable's literal 1M id (Fable 5.2
    // since 2026-11-10). `opus` / `opus[1m]` follow "latest opus" semantics →
    // Opus 5.6 (since 2026-12-22), and both land on the `[1m]` variant because that is the id
    // whose client-side denominator is 1M. Version-pinned aliases
    // (`fable-5-1`, `fable-5`, `opus-4.8`, `opus-4.7`, ...) remain pinned.
    expect(MODEL_ALIASES).toEqual({
      fable: 'claude-fable-5-2[1m]',
      'fable[1m]': 'claude-fable-5-2[1m]',
      'fable-5-2': 'claude-fable-5-2[1m]',
      'fable-5-2[1m]': 'claude-fable-5-2[1m]',
      'fable-5-1': 'claude-fable-5-1[1m]',
      'fable-5-1[1m]': 'claude-fable-5-1[1m]',
      'fable-5': 'claude-fable-5[1m]',
      'fable-5[1m]': 'claude-fable-5[1m]',
      // `sonnet` / `haiku` / `luna` follow the llmux alias owners (#1120;
      // sonnet → Sonnet 5.6 on 2026-12-22).
      sonnet: 'claude-sonnet-5-6[1m]',
      'sonnet[1m]': 'claude-sonnet-5-6[1m]',
      'sonnet-5-6': 'claude-sonnet-5-6[1m]',
      'sonnet-5-6[1m]': 'claude-sonnet-5-6[1m]',
      'sonnet-5-5': 'claude-sonnet-5-5[1m]',
      'sonnet-5-5[1m]': 'claude-sonnet-5-5[1m]',
      'sonnet-4.6': 'claude-sonnet-4-6',
      'sonnet-4.6[1m]': 'claude-sonnet-4-6[1m]',
      'sonnet-4.5': 'claude-sonnet-4-5-20250929',
      opus: 'claude-opus-5-6[1m]',
      'opus-5-6': 'claude-opus-5-6[1m]',
      'opus-5-5': 'claude-opus-5-5[1m]',
      'opus-5': 'claude-opus-5',
      'opus-4.8': 'claude-opus-4-8',
      'opus-4.7': 'claude-opus-4-7',
      'opus-4.6': 'claude-opus-4-6',
      'opus-4.5': 'claude-opus-4-5-20251101',
      haiku: 'claude-haiku-5-5[1m]',
      'haiku[1m]': 'claude-haiku-5-5[1m]',
      'haiku-5-5': 'claude-haiku-5-5[1m]',
      'haiku-5-5[1m]': 'claude-haiku-5-5[1m]',
      'haiku-4.5': 'claude-haiku-4-5-20251001',
      // `gpt` stays on gpt-5.6-sol; it is no longer the DEFAULT_MODEL pointer
      // (DEFAULT_MODEL follows `opus` since 2026-11-19). `gpt5.5` was removed
      // with the gpt-5.5 retirement.
      gpt: 'gpt-5.6-sol',
      'gpt-5.6': 'gpt-5.6-sol',
      'gpt5.6': 'gpt-5.6-sol',
      // `sol` / `sol[1m]` follow the newest sol generation and land on its
      // `[1m]` row (gpt-6.2-sol since 2026-11-18; gpt-6.1-sol from
      // 2026-10-14). The generation spellings `gpt-6.2` / `gpt-6.1` stay on
      // their own generation's sol — gpt-5.6-sol stays reachable by literal
      // id and the pinned `gpt-5.6` / `gpt5.6` aliases above.
      sol: 'gpt-6.2-sol[1m]',
      'sol[1m]': 'gpt-6.2-sol[1m]',
      'gpt-6.2': 'gpt-6.2-sol[1m]',
      'gpt-6.1': 'gpt-6.1-sol[1m]',
      // `terra` / `terra[1m]` follow the newest terra generation and land
      // on its `[1m]` row (2026-11-10) — gpt-5.6-terra stays reachable by
      // literal id.
      terra: 'gpt-6.1-terra[1m]',
      'terra[1m]': 'gpt-6.1-terra[1m]',
      luna: 'gpt-6-luna[1m]',
      'luna[1m]': 'gpt-6-luna[1m]',
      // `astra` / `astra[1m]` follow the newest astra generation
      // (gpt-6.3-astra since 2026-12-13; gpt-6.2-astra from 2026-11-18,
      // gpt-6-astra from 2026-09-07) and
      // resolve to the `[1m]` opt-in id (same rule as `opus` / `fable`) so a
      // user typing `astra` doesn't silently get a fifth of the window they
      // meant; the bare 272k ids stay selectable via their literal
      // spellings. `astra[1m]` mirrors the `sol[1m]` precedent — the tier
      // shorthand + explicit `[1m]` spelling is real muscle-memory input and
      // the llmux catalog only advertises the bare `astra`. `gpt-6.3` is
      // generation 6.3's spelling — 6.3 ships only astra. The gpt-6
      // generation spellings stay pinned to gpt-6-astra[1m]; `gpt` above
      // still points at gpt-5.6-sol.
      astra: 'gpt-6.3-astra[1m]',
      'astra[1m]': 'gpt-6.3-astra[1m]',
      'gpt-6.3': 'gpt-6.3-astra[1m]',
      'gpt-6': 'gpt-6-astra[1m]',
      gpt6: 'gpt-6-astra[1m]',
      'opus[1m]': 'claude-opus-5-6[1m]',
      'opus-5-6[1m]': 'claude-opus-5-6[1m]',
      'opus-5-5[1m]': 'claude-opus-5-5[1m]',
      'opus-5[1m]': 'claude-opus-5[1m]',
      'opus-4.8[1m]': 'claude-opus-4-8[1m]',
      'opus-4.7[1m]': 'claude-opus-4-7[1m]',
      'opus-4.6[1m]': 'claude-opus-4-6[1m]',
    });
  });

  it('DEFAULT_MODEL is a member of AVAILABLE_MODELS', () => {
    expect(AVAILABLE_MODELS as readonly string[]).toContain(DEFAULT_MODEL);
  });

  it('DEFAULT_MODEL follows the `opus` alias (owner instruction 2026-11-19)', () => {
    // The default moved off the `gpt` pointer; `gpt` itself did not move.
    expect(DEFAULT_MODEL).toBe(MODEL_ALIASES.opus);
    expect(DEFAULT_MODEL).toBe('claude-opus-5-6[1m]');
    expect(MODEL_ALIASES.gpt).toBe('gpt-5.6-sol');
  });
});

describe('Issue #656 — getModelDisplayName covers every AVAILABLE_MODELS entry', () => {
  const store = makeStore();
  for (const model of AVAILABLE_MODELS) {
    it(`returns a non-empty label for '${model}' (not the raw id)`, () => {
      const label = store.getModelDisplayName(model);
      expect(label).toBeTruthy();
      expect(label.length).toBeGreaterThan(0);
      // Display labels are curated (e.g. "Opus 4.7"); they must not equal
      // the raw model id string itself. A `default` branch leaking the raw
      // id back means we forgot to add a case.
      expect(label).not.toBe(model);
    });
  }

  it("appends ' (1M)' to [1m] variant labels", () => {
    const store = makeStore();
    expect(store.getModelDisplayName('claude-opus-4-7[1m]')).toBe('Opus 4.7 (1M)');
    expect(store.getModelDisplayName('claude-opus-4-6[1m]')).toBe('Opus 4.6 (1M)');
  });
});

describe('Issue #656 — coerceToAvailableModel', () => {
  it('passes through every known AVAILABLE_MODELS entry unchanged', () => {
    for (const model of AVAILABLE_MODELS) {
      expect(coerceToAvailableModel(model)).toBe(model);
    }
  });

  it('lowercases uppercase [1M] typo → [1m] (case-insensitive round-trip)', () => {
    expect(coerceToAvailableModel('claude-opus-4-7[1M]')).toBe('claude-opus-4-7[1m]');
    expect(coerceToAvailableModel('claude-opus-4-6[1M]')).toBe('claude-opus-4-6[1m]');
  });

  it('trims surrounding whitespace then passes through', () => {
    expect(coerceToAvailableModel('  claude-sonnet-4-6  ')).toBe('claude-sonnet-4-6');
    expect(coerceToAvailableModel('\tclaude-opus-4-7[1m]\n')).toBe('claude-opus-4-7[1m]');
  });

  it('preserves legacy-but-still-valid opus-4-5 (NOT forced to DEFAULT)', () => {
    // Regression guard: previous code in loadSettings force-reset opus-4-5 to
    // DEFAULT. #656 keeps it as a valid allow-list member.
    expect(coerceToAvailableModel('claude-opus-4-5-20251101')).toBe('claude-opus-4-5-20251101');
  });

  it('coerces unknown / garbage values to DEFAULT_MODEL', () => {
    expect(coerceToAvailableModel('bogus-model')).toBe(DEFAULT_MODEL);
    expect(coerceToAvailableModel('claude-sonnet-3-5')).toBe(DEFAULT_MODEL);
  });

  it('handles null / undefined / empty / non-string inputs safely', () => {
    expect(coerceToAvailableModel(null)).toBe(DEFAULT_MODEL);
    expect(coerceToAvailableModel(undefined)).toBe(DEFAULT_MODEL);
    expect(coerceToAvailableModel('')).toBe(DEFAULT_MODEL);
    expect(coerceToAvailableModel('   ')).toBe(DEFAULT_MODEL);
  });
});

describe('migrateLegacyTheme', () => {
  it('maps legacy A to minimal', () => {
    expect(migrateLegacyTheme('A')).toBe('minimal');
  });

  it('maps legacy G to default', () => {
    expect(migrateLegacyTheme('G')).toBe('default');
  });

  it('maps legacy C to compact', () => {
    expect(migrateLegacyTheme('C')).toBe('compact');
  });

  it('returns default for unknown input', () => {
    expect(migrateLegacyTheme('unknown')).toBe('default');
  });

  it('returns as-is when already a 3-tier theme', () => {
    expect(migrateLegacyTheme('default')).toBe('default');
  });
});

describe('resolveThemeInput', () => {
  const store = makeStore();

  it('resolves "default" to default', () => {
    expect(store.resolveThemeInput('default')).toBe('default');
  });

  it('resolves "compact" to compact', () => {
    expect(store.resolveThemeInput('compact')).toBe('compact');
  });

  it('resolves "minimal" to minimal', () => {
    expect(store.resolveThemeInput('minimal')).toBe('minimal');
  });

  it('resolves legacy letter A to minimal', () => {
    expect(store.resolveThemeInput('A')).toBe('minimal');
  });

  it('resolves "reset" to reset', () => {
    expect(store.resolveThemeInput('reset')).toBe('reset');
  });
});

describe('epicTasks (E4 ④a-2)', () => {
  it('is off by default and for anything stored that is not exactly true; set on and off', () => {
    const store = makeStore();
    expect(store.getUserEpicTasks('U1')).toBe(false);
    store.setUserEpicTasks('U1', true);
    expect(store.getUserEpicTasks('U1')).toBe(true);
    store.setUserEpicTasks('U1', false);
    expect(store.getUserEpicTasks('U1')).toBe(false);
    // A hand-edited value that is not `true` does not turn epics on.
    (store as any).settings.U1.epicTasks = 'yes';
    expect(store.getUserEpicTasks('U1')).toBe(false);
  });
});

describe('projects', () => {
  it('is off by default and for anything stored that is not exactly true; set on and off', () => {
    const store = makeStore();
    expect(store.getUserProjects('U1')).toBe(false);
    store.setUserProjects('U1', true);
    expect(store.getUserProjects('U1')).toBe(true);
    store.setUserProjects('U1', false);
    expect(store.getUserProjects('U1')).toBe(false);
    (store as any).settings.U1.projects = 'yes';
    expect(store.getUserProjects('U1')).toBe(false);
  });
});

describe('Sandbox + network toggles', () => {
  it('defaults sandbox to ON (disabled=false) and network to ON (disabled=false)', () => {
    const store = makeStore();
    expect(store.getUserSandboxDisabled('U1')).toBe(false);
    expect(store.getUserNetworkDisabled('U1')).toBe(false);
  });

  it('persists sandboxDisabled + networkDisabled independently', () => {
    const store = makeStore();
    store.setUserSandboxDisabled('U1', true);
    store.setUserNetworkDisabled('U1', true);
    expect(store.getUserSandboxDisabled('U1')).toBe(true);
    expect(store.getUserNetworkDisabled('U1')).toBe(true);

    store.setUserNetworkDisabled('U1', false);
    expect(store.getUserSandboxDisabled('U1')).toBe(true);
    expect(store.getUserNetworkDisabled('U1')).toBe(false);
  });

  it('keeps settings isolated per user', () => {
    const store = makeStore();
    store.setUserNetworkDisabled('U1', true);
    expect(store.getUserNetworkDisabled('U1')).toBe(true);
    expect(store.getUserNetworkDisabled('U2')).toBe(false);
  });

  it('survives a reload from disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-reload-'));
    const s1 = new UserSettingsStore(dir);
    s1.setUserNetworkDisabled('U1', true);
    s1.setUserSandboxDisabled('U1', true);

    const s2 = new UserSettingsStore(dir);
    expect(s2.getUserSandboxDisabled('U1')).toBe(true);
    expect(s2.getUserNetworkDisabled('U1')).toBe(true);
  });
});

describe('llmux key access (the `key` command; dashboard Claude Code 키 tab)', () => {
  it('is off by default — for every user, a record without the field included', () => {
    const store = makeStore();
    expect(store.getLlmuxKeyAccess('U1')).toBe(false);
    store.setUserSandboxDisabled('U1', false);
    expect(store.getLlmuxKeyAccess('U1')).toBe(false);
  });

  it('an admin turns one person on and off; it survives a reload and leaves the others off', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-llmux-key-'));
    const s1 = new UserSettingsStore(dir);
    s1.setLlmuxKeyAccess('U1', true);
    expect(s1.getLlmuxKeyAccess('U1')).toBe(true);
    expect(s1.getLlmuxKeyAccess('U2')).toBe(false);
    expect(new UserSettingsStore(dir).getLlmuxKeyAccess('U1')).toBe(true);
    s1.setLlmuxKeyAccess('U1', false);
    expect(new UserSettingsStore(dir).getLlmuxKeyAccess('U1')).toBe(false);
  });

  it('a pending revocation is remembered across a reload; clearing it for an unknown user creates no record', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-llmux-revoke-'));
    const s1 = new UserSettingsStore(dir);
    expect(s1.getLlmuxKeyRevokePending('U1')).toBe(false);
    s1.setLlmuxKeyRevokePending('U1', true);
    expect(new UserSettingsStore(dir).getLlmuxKeyRevokePending('U1')).toBe(true);
    s1.setLlmuxKeyRevokePending('U1', false);
    expect(new UserSettingsStore(dir).getLlmuxKeyRevokePending('U1')).toBe(false);
    s1.setLlmuxKeyRevokePending('U_NOBODY', false);
    expect(s1.getAllUsers().some((u) => u.userId === 'U_NOBODY')).toBe(false);
  });
});

describe('updateUserJiraInfo (regression: must not reset unrelated fields)', () => {
  // Before the patchUserSettings refactor, updateUserJiraInfo overwrote the
  // whole settings record — silently zeroing out sandboxDisabled,
  // networkDisabled, sessionTheme, notifications, etc. This test pins the
  // new behaviour so we never regress.
  it('preserves sandboxDisabled + networkDisabled when syncing Jira info', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-jira-'));

    // Seed Slack↔Jira mapping on disk before constructing the store.
    const mappingFile = path.join(dir, 'slack_jira_mapping.json');
    fs.writeFileSync(
      mappingFile,
      JSON.stringify({ U1: { jiraAccountId: 'jira-U1', name: 'Alice', slackName: 'alice' } }, null, 2),
      'utf8',
    );

    const store = new UserSettingsStore(dir);
    store.setUserSandboxDisabled('U1', true);
    store.setUserNetworkDisabled('U1', true);
    store.setUserEmail('U1', 'alice@example.com');

    const changed = store.updateUserJiraInfo('U1', 'alice');
    expect(changed).toBe(true);

    // Jira fields updated …
    expect(store.getUserJiraAccountId('U1')).toBe('jira-U1');
    expect(store.getUserJiraName('U1')).toBe('Alice');
    // … but unrelated fields must still be intact.
    expect(store.getUserSandboxDisabled('U1')).toBe(true);
    expect(store.getUserNetworkDisabled('U1')).toBe(true);
    expect(store.getUserEmail('U1')).toBe('alice@example.com');
  });
});

// #617 — Compaction Tracking + Per-User Threshold
// Covers AC1 (validation + persistence 50–95) and AC2 (default=80 when unset).
describe('validateCompactThreshold (#617 AC1)', () => {
  it('AC1: rejects 49 (below min)', () => {
    expect(() => validateCompactThreshold(49)).toThrow(/50, 95/);
  });

  it('AC1: accepts 50 (lower boundary)', () => {
    expect(validateCompactThreshold(50)).toBe(50);
  });

  it('AC1: accepts 80 (mid-range)', () => {
    expect(validateCompactThreshold(80)).toBe(80);
  });

  it('AC1: accepts 95 (upper boundary)', () => {
    expect(validateCompactThreshold(95)).toBe(95);
  });

  it('AC1: rejects 96 (above max)', () => {
    expect(() => validateCompactThreshold(96)).toThrow(/50, 95/);
  });

  it('AC1: rejects non-numeric "abc" (type guard)', () => {
    expect(() => validateCompactThreshold('abc')).toThrow(/integer/);
  });

  it('AC1: rejects fractional 3.5 (integer guard)', () => {
    expect(() => validateCompactThreshold(3.5)).toThrow(/integer/);
  });

  it('AC1: rejects fractional 80.5 even if inside range (integer guard)', () => {
    expect(() => validateCompactThreshold(80.5)).toThrow(/integer/);
  });

  it('AC1: exposes MIN=50, MAX=95 constants', () => {
    expect(COMPACT_THRESHOLD_MIN).toBe(50);
    expect(COMPACT_THRESHOLD_MAX).toBe(95);
  });
});

describe('UserSettingsStore.getUserCompactThreshold / clearUserCompactThreshold (#617 AC2)', () => {
  it('AC2: returns DEFAULT_COMPACT_THRESHOLD=80 when user has no settings', () => {
    const store = makeStore();
    expect(DEFAULT_COMPACT_THRESHOLD).toBe(80);
    expect(store.getUserCompactThreshold('U_NEW')).toBe(80);
  });

  it('AC2: returns 80 when user exists but compactThreshold is unset', () => {
    const store = makeStore();
    // Seed unrelated field so the record exists without compactThreshold.
    store.setUserSandboxDisabled('U1', true);
    expect(store.getUserCompactThreshold('U1')).toBe(80);
  });

  // The per-user percentage is no longer written (session-token thresholds replaced it in
  // ebf1177a); a persisted legacy value is still read for conversion, then cleared.
  function dirWithLegacyThresholds(thresholds: Record<string, number>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-compact-'));
    const users = Object.fromEntries(
      Object.entries(thresholds).map(([userId, compactThreshold]) => [userId, { userId, compactThreshold }]),
    );
    fs.writeFileSync(path.join(dir, 'user-settings.json'), JSON.stringify(users), 'utf8');
    return dir;
  }

  it('reads a legacy persisted threshold per user', () => {
    const store = new UserSettingsStore(dirWithLegacyThresholds({ U1: 60, U2: 90 }));
    expect(store.getUserCompactThreshold('U1')).toBe(60);
    expect(store.getUserCompactThreshold('U2')).toBe(90);
  });

  it('clearUserCompactThreshold drops the legacy value, persists, and leaves other users alone', () => {
    const dir = dirWithLegacyThresholds({ U1: 65, U2: 70 });
    const store = new UserSettingsStore(dir);
    store.clearUserCompactThreshold('U1');
    expect(store.getUserCompactThreshold('U1')).toBe(DEFAULT_COMPACT_THRESHOLD);
    expect(store.getUserCompactThreshold('U2')).toBe(70);
    expect(new UserSettingsStore(dir).getUserCompactThreshold('U1')).toBe(DEFAULT_COMPACT_THRESHOLD);
  });
});

describe('the removed Slack-instruction → dashboard-task flag (#855)', () => {
  it('an old settings file that still has it loads, and the rest of the user is read as before', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-task-entry-'));
    fs.writeFileSync(
      path.join(dir, 'user-settings.json'),
      JSON.stringify({ U1: { userId: 'U1', accepted: true, slackTaskEntry: true, epicTasks: true } }),
    );
    const store = new UserSettingsStore(dir);
    expect(store.getUserSettings('U1')?.accepted).toBe(true);
    expect(store.getUserEpicTasks('U1')).toBe(true);
    expect((store as unknown as Record<string, unknown>).getUserSlackTaskEntry).toBeUndefined();
  });
});

describe('dashboard surface layouts (.prd/21)', () => {
  it('empty by default, per user; a saved document is read back checked; a broken stored value reads as empty', () => {
    const store = makeStore();
    expect(store.getUserDashboardLayout('U1')).toEqual({ v: 1 });
    store.setUserDashboardLayout('U1', { v: 1, active: { card: '3' }, thread: { mode: 'theme' } });
    expect(store.getUserDashboardLayout('U1')).toEqual({ v: 1, active: { card: '3' }, thread: { mode: 'theme' } });
    expect(store.getUserDashboardLayout('U2')).toEqual({ v: 1 });
    (store as any).settings.U1.dashboardLayout = { v: 9 };
    expect(store.getUserDashboardLayout('U1')).toEqual({ v: 1 });
  });
});

describe('dashboard view plan (SSOT 2026-11-01 ④, .prd/20)', () => {
  it('is 1안 by default, per user; 2 and 3 are kept; anything else reads as 1', () => {
    const store = makeStore();
    expect(store.getUserDashboardPlan('U1')).toBe('1');
    store.setUserDashboardPlan('U1', '3');
    expect(store.getUserDashboardPlan('U1')).toBe('3');
    expect(store.getUserDashboardPlan('U2')).toBe('1');
    store.setUserDashboardPlan('U1', '2');
    expect(store.getUserDashboardPlan('U1')).toBe('2');
    (store as any).settings.U1.dashboardPlan = 'x';
    expect(store.getUserDashboardPlan('U1')).toBe('1');
  });
});

describe('dashboard view mode (SSOT 2026-11-01)', () => {
  it('is minimal by default, per user, and a saved value is read back', () => {
    const store = makeStore();
    expect(store.getUserDashboardMode('U1')).toBe('minimal');
    store.setUserDashboardMode('U1', 'advanced');
    expect(store.getUserDashboardMode('U1')).toBe('advanced');
    expect(store.getUserDashboardMode('U2')).toBe('minimal');
    store.setUserDashboardMode('U1', 'minimal');
    expect(store.getUserDashboardMode('U1')).toBe('minimal');
  });

  it('survives a reload from disk; an unknown stored value reads as minimal', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-view-mode-'));
    new UserSettingsStore(dir).setUserDashboardMode('U1', 'advanced');
    expect(new UserSettingsStore(dir).getUserDashboardMode('U1')).toBe('advanced');
    const file = path.join(dir, 'user-settings.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.U1.dashboardMode = 'detail';
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new UserSettingsStore(dir).getUserDashboardMode('U1')).toBe('minimal');
  });

  it('a view switch drops no cached system prompt — the dashboard view feeds no prompt', async () => {
    const { setSettingsPromptInvalidationHook } = await import('../user-settings-store');
    const store = makeStore();
    store.setUserEpicTasks('U1', false); // the record exists (an accepted user)
    const hook = vi.fn();
    setSettingsPromptInvalidationHook(hook);
    try {
      store.setUserDashboardMode('U1', 'advanced');
      expect(hook).not.toHaveBeenCalled();
      expect(store.getUserDashboardMode('U1')).toBe('advanced');
    } finally {
      setSettingsPromptInvalidationHook(undefined);
    }
  });
});

describe('autogoal mode (S2) + goal max-continuations (S4)', () => {
  it('autogoal defaults to false and toggles per-user', () => {
    const store = makeStore();
    expect(store.getUserAutoGoalEnabled('U1')).toBe(false);
    expect(store.toggleUserAutoGoalEnabled('U1')).toBe(true);
    expect(store.getUserAutoGoalEnabled('U1')).toBe(true);
    expect(store.toggleUserAutoGoalEnabled('U1')).toBe(false);
    store.setUserAutoGoalEnabled('U2', true);
    expect(store.getUserAutoGoalEnabled('U1')).toBe(false);
    expect(store.getUserAutoGoalEnabled('U2')).toBe(true);
  });

  it('validateGoalMaxContinuations clamps to [1, 1000] and rejects non-integers', () => {
    expect(validateGoalMaxContinuations(100)).toBe(100);
    expect(validateGoalMaxContinuations(5000)).toBe(GOAL_MAX_CONTINUATIONS_MAX);
    expect(validateGoalMaxContinuations(0)).toBe(GOAL_MAX_CONTINUATIONS_MIN);
    expect(() => validateGoalMaxContinuations(1.5)).toThrow();
    expect(() => validateGoalMaxContinuations('x' as unknown as number)).toThrow();
  });

  it('goal max-continuations is undefined until set, then persists per-user', () => {
    const store = makeStore();
    expect(store.getUserGoalMaxContinuations('U1')).toBeUndefined();
    store.setUserGoalMaxContinuations('U1', 50);
    expect(store.getUserGoalMaxContinuations('U1')).toBe(50);
    expect(store.getUserGoalMaxContinuations('U2')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// llmux model catalog — catalog-aware selection (grok-4.5)
//
// The static AVAILABLE_MODELS allow-list above stays byte-identical (#656);
// the catalog is a runtime OVERLAY that extends selection. These tests use
// the modelCatalog test hooks to seed/clear the overlay.
// ---------------------------------------------------------------------------
describe('llmux model catalog overlay (grok-4.5 selection)', () => {
  const GROK = {
    id: 'grok-4.5',
    aliases: ['grok'],
    name: 'Grok 4.5',
    efforts: ['low', 'medium', 'high'],
    max_context: 500_000,
    group: 'grok',
  };

  afterEach(() => {
    modelCatalog.__testReset();
  });

  it("resolveModelInput('grok') resolves via the catalog alias", () => {
    modelCatalog.__testSeed([GROK]);
    const store = makeStore();
    expect(store.resolveModelInput('grok')).toBe('grok-4.5');
  });

  it("resolveModelInput('grok-4.5') resolves the catalog id", () => {
    modelCatalog.__testSeed([GROK]);
    const store = makeStore();
    expect(store.resolveModelInput('grok-4.5')).toBe('grok-4.5');
  });

  it('static ids/aliases still win over the catalog', () => {
    modelCatalog.__testSeed([GROK]);
    const store = makeStore();
    expect(store.resolveModelInput('opus')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('gpt-5.6-sol')).toBe('gpt-5.6-sol');
  });

  it("coerceToAvailableModel('grok-4.5') preserves the catalog id (not DEFAULT_MODEL)", () => {
    modelCatalog.__testSeed([GROK]);
    expect(coerceToAvailableModel('grok-4.5')).toBe('grok-4.5');
  });

  it("getModelDisplayName('grok-4.5') uses the catalog display name", () => {
    modelCatalog.__testSeed([GROK]);
    const store = makeStore();
    expect(store.getModelDisplayName('grok-4.5')).toBe('Grok 4.5');
  });

  it('with the catalog empty, unknown ids still coerce to DEFAULT_MODEL', () => {
    expect(coerceToAvailableModel('grok-4.5')).toBe(DEFAULT_MODEL);
    const store = makeStore();
    expect(store.resolveModelInput('grok')).toBeNull();
    expect(store.getModelDisplayName('grok-4.5')).toBe('grok-4.5');
  });

  it('the `[1m]` fable catalog variant IS selectable (2026-08-26 probe supersedes the old filter)', () => {
    // Superseded: `isCatalogIdSelectable` used to drop `claude-fable-5[1m]`.
    // The live llmux probe showed the literal id is accepted upstream and is
    // the ONLY spelling for which the client reports a 1M denominator, so the
    // filter is gone and the id is both catalog- and statically-selectable.
    modelCatalog.__testSeed([
      {
        id: 'claude-fable-5[1m]',
        aliases: [],
        name: 'Claude Fable 5',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        max_context: 1_000_000,
        group: 'claude',
      },
      GROK,
    ]);
    const store = makeStore();
    expect(store.resolveModelInput('claude-fable-5[1m]')).toBe('claude-fable-5[1m]');
    expect(coerceToAvailableModel('claude-fable-5[1m]')).toBe('claude-fable-5[1m]');
    // Opus [1m] variants stay selectable (static list) and grok is untouched.
    expect(store.resolveModelInput('claude-opus-4-8[1m]')).toBe('claude-opus-4-8[1m]');
    expect(store.resolveModelInput('grok-4.5')).toBe('grok-4.5');
  });
});

// ---------------------------------------------------------------------------
// Fake `grok-*[1m]` inputs (2026-08-26). llmux's grok provider forwards any
// `grok-*` id VERBATIM upstream, so `grok-4.6[1m]` would reach xAI as a model
// name that does not exist — and silently rewriting it to `grok-4.6` would
// serve a different model than the one asked for. The store must therefore
// distinguish REJECTED (visible, with a suggestion) from UNKNOWN (typo).
// ---------------------------------------------------------------------------
describe('model input resolution — accepted / rejected / unknown', () => {
  afterEach(() => {
    modelCatalog.__testReset();
  });

  it('accepts the requested aliases and canonical ids', () => {
    const store = makeStore();
    expect(store.resolveModelInput('fable')).toBe('claude-fable-5-2[1m]');
    expect(store.resolveModelInput('fable[1m]')).toBe('claude-fable-5-2[1m]');
    expect(store.resolveModelInput('fable-5-1')).toBe('claude-fable-5-1[1m]');
    expect(store.resolveModelInput('opus')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('opus[1m]')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('opus-5')).toBe('claude-opus-5');
    expect(store.resolveModelInput('sol[1m]')).toBe('gpt-6.2-sol[1m]');
    expect(store.resolveModelInput('astra')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('terra')).toBe('gpt-6.1-terra[1m]');
    expect(store.resolveModelInput('grok-4.6')).toBe('grok-4.6');
  });

  it('resolves bare grok-4.6 with NO llmux catalog snapshot loaded', () => {
    // Static declaration, not catalog-derived: a cold start must still be able
    // to select the model whose 450k auto-compact default is declared policy.
    const store = makeStore();
    expect(store.resolveModelInput('grok-4.6')).toBe('grok-4.6');
    expect(coerceToAvailableModel('grok-4.6')).toBe('grok-4.6');
  });

  it('REJECTS grok-4.6[1m] visibly with a `grok-4.6` suggestion', () => {
    const store = makeStore();
    const result = store.resolveModelInputDetailed('grok-4.6[1m]');
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') throw new Error('unreachable');
    expect(result.suggestedModel).toBe('grok-4.6');
    expect(result.rejectedReason).toContain('grok-4.6[1m]');
    expect(result.rejectedReason).toContain('grok-4.6');
  });

  it('never normalizes or persists a fake grok `[1m]` id', () => {
    const store = makeStore();
    expect(store.resolveModelInput('grok-4.6[1m]')).toBeNull();
    expect(coerceToAvailableModel('grok-4.6[1m]')).toBe(DEFAULT_MODEL);
  });

  it('rejects a fake grok `[1m]` id even when the catalog advertises it', () => {
    // Defence in depth: llmux must never be able to make the harness persist
    // an id its own grok provider would forward verbatim to xAI.
    modelCatalog.__testSeed([
      { id: 'grok-4.6[1m]', aliases: [], name: 'Grok 4.6 1M', efforts: ['low'], max_context: 1_000_000, group: 'grok' },
    ]);
    const store = makeStore();
    expect(store.resolveModelInput('grok-4.6[1m]')).toBeNull();
    expect(coerceToAvailableModel('grok-4.6[1m]')).toBe(DEFAULT_MODEL);
  });

  it('does NOT force a catalog refresh for a rejected id (only for unknown ones)', async () => {
    const store = makeStore();
    const refresh = vi.spyOn(modelCatalog, 'refresh').mockResolvedValue(undefined as never);
    try {
      const rejected = await store.resolveModelInputDetailedWithRefresh('grok-4.6[1m]');
      expect(rejected.status).toBe('rejected');
      expect(refresh).not.toHaveBeenCalled();

      const unknown = await store.resolveModelInputDetailedWithRefresh('totally-made-up');
      expect(unknown.status).toBe('unknown');
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      refresh.mockRestore();
    }
  });

  it('reports an unknown typo as `unknown`, not `rejected`', () => {
    const store = makeStore();
    expect(store.resolveModelInputDetailed('opuss').status).toBe('unknown');
    expect(store.resolveModelInputDetailed('').status).toBe('unknown');
  });
});

// SSOT 2026-10-23 T2 — the dashboard settings page writes through this store,
// so a save must never leave a torn live file (rules/config.md rule 3), and a
// rating change from the page records the same pending note `rate +` does.
describe('dashboard settings writes (SSOT 2026-10-23 T2)', () => {
  it('changeUserRating clamps, stores and records the pending change only when it moved', () => {
    const s = makeStore();
    expect(s.changeUserRating('U1', 8)).toEqual({ from: 5, to: 8 });
    expect(s.getUserRating('U1')).toBe(8);
    expect(s.consumePendingRatingChange('U1')).toEqual({ from: 5, to: 8 });
    expect(s.changeUserRating('U1', 8)).toEqual({ from: 8, to: 8 });
    expect(s.consumePendingRatingChange('U1')).toBeNull();
    expect(s.changeUserRating('U1', 42)).toEqual({ from: 8, to: 10 });
  });

  it('saves through atomicWriteJson: the previous generation is kept as .bak', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uss-atomic-'));
    const s = new UserSettingsStore(dir);
    s.setUserEmail('U1', 'a@example.com');
    s.setUserEmail('U1', 'b@example.com');
    const live = JSON.parse(fs.readFileSync(path.join(dir, 'user-settings.json'), 'utf8'));
    const bak = JSON.parse(fs.readFileSync(path.join(dir, 'user-settings.json.bak'), 'utf8'));
    expect(live.U1.email).toBe('b@example.com');
    expect(bak.U1.email).toBe('a@example.com');
  });
});
