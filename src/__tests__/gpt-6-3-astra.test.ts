/**
 * Locks the gpt-6.3-astra wiring, added 2026-12-13.
 *
 * OpenAI released `gpt-6.3-astra` (display "GPT-6.3 Astra") on 2026-12-11
 * (openai/codex models.json @ 219674a, priority 1 — the new bundled Codex
 * default). Generation 6.3 ships only Astra: there is no 6.3 sol, terra or
 * luna. Per models.json its context_window is 272000, the same as
 * gpt-6.2-astra; the published 1,050,000 API maximum is reached through the
 * `[1m]` opt-in. It is served through llmux's codex backend group: llmux
 * forwards the slug verbatim and strips one trailing `[1m]` before
 * forwarding. llmux moves its own `astra` alias to gpt-6.3-astra[1m] and adds
 * the generation alias `gpt-6.3` (→ gpt-6.3-astra) in the same sweep.
 *
 * Load-bearing contracts:
 *   1. `astra` / `astra[1m]` / `gpt-6.3` select `gpt-6.3-astra[1m]` — a family
 *      shorthand lands on the newest `[1m]` row. `gpt-6.2` stays on
 *      gpt-6.2-sol[1m] (sol is 6.2's flagship); `gpt-6.1`, `gpt-6` / `gpt6`,
 *      `sol`, `terra`, `luna` and `gpt` do not move.
 *   2. Every older id stays selectable by its literal spelling (#656),
 *      gpt-6.2-astra and gpt-6.2-astra[1m] included.
 *   3. Bare `gpt-6.3-astra` is a DECLARED policy row with the gpt-6.2-astra
 *      numbers (272k / 249k / 240k). The `[1m]` id takes the shared GPT 1M
 *      suffix rule (1M / 977k / 600k).
 *   4. Its own price row ($8 / $40 / $0.40, no cache-write charge on the
 *      codex wire) prices `gpt-6.3-astra`, `gpt-6.3-astra[1m]` and the bare
 *      generation id `gpt-6.3`, so none of them falls through to the
 *      Sonnet-rate fallback.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { __TEST_ONLY_VALID_MODELS } from '../deploy/main-env-bootstrap';
import { createHostPricing } from '../metrics/host-pricing';
import { CANONICAL_MODEL_IDS, DEFAULT_COMPACT_HEADROOM, resolveModelProfile } from '../metrics/model-profile';
import {
  calculateTokenCost,
  findModelPricing,
  getModelSpec,
  hasModelPricing,
  isGpt6Model,
  isGpt56Model,
  isNativeOneMModel,
  resolveAutoCompactTokens,
  resolveContextWindow,
  resolveModelInputCompatibility,
} from '../metrics/model-registry';
import { clampEffortToModel, modelCatalog, runsPersistentNatively, sdkEffortForModel } from '../model-catalog';
import { safeMaxAutoCompactTokens } from '../session/autocompact-policy';
import { effortMenuFor } from '../session/effort-menu';
import {
  AVAILABLE_MODELS,
  coerceToAvailableModel,
  DEFAULT_MODEL,
  MODEL_ALIASES,
  UserSettingsStore,
} from '../user-settings-store';

function makeStore(): UserSettingsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt63-astra-test-'));
  return new UserSettingsStore(dir);
}

// The llmux catalog rows as llmux advertises them from 2026-12-13: `astra` on
// the astra `[1m]` id, the generation alias `gpt-6.3` on the bare id. Their
// effort menu ends at `persistent` since 2026-12-14 (llmux #349).
const ASTRA_1M_CATALOG_ROW = {
  id: 'gpt-6.3-astra[1m]',
  aliases: ['astra'],
  name: 'GPT-6.3-Astra [1M]',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  max_context: 1_000_000,
  group: 'codex',
};
const ASTRA_CATALOG_ROW = {
  id: 'gpt-6.3-astra',
  aliases: ['gpt-6.3'],
  name: 'GPT-6.3-Astra',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  max_context: 272_000,
  group: 'codex',
};

afterEach(() => {
  modelCatalog.__testReset();
});

describe('gpt-6.3-astra — release wiring', () => {
  it('lists the bare id AND the `[1m]` opt-in as selectable ids', () => {
    const models = AVAILABLE_MODELS as readonly string[];
    expect(models).toContain('gpt-6.3-astra');
    expect(models).toContain('gpt-6.3-astra[1m]');
  });

  it('the import-lean bootstrap mirror lists both ids too', () => {
    expect(__TEST_ONLY_VALID_MODELS.has('gpt-6.3-astra')).toBe(true);
    expect(__TEST_ONLY_VALID_MODELS.has('gpt-6.3-astra[1m]')).toBe(true);
  });

  it('is SELECTABLE but NOT the default — DEFAULT_MODEL follows `opus`', () => {
    expect(DEFAULT_MODEL).toBe(MODEL_ALIASES.opus);
    expect(DEFAULT_MODEL).not.toBe('gpt-6.3-astra[1m]');
  });

  it('astra / astra[1m] / gpt-6.3 point at gpt-6.3-astra[1m]', () => {
    expect(MODEL_ALIASES.astra).toBe('gpt-6.3-astra[1m]');
    expect(MODEL_ALIASES['astra[1m]']).toBe('gpt-6.3-astra[1m]');
    expect(MODEL_ALIASES['gpt-6.3']).toBe('gpt-6.3-astra[1m]');
  });

  it('resolveModelInput resolves the shorthands, case- and whitespace-insensitively', () => {
    const store = makeStore();
    expect(store.resolveModelInput('astra')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('astra[1m]')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('  ASTRA[1M] ')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('gpt-6.3')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput(' GPT-6.3 ')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('gpt-6.2')).toBe('gpt-6.2-sol[1m]');
  });

  it('accepts both literal ids as themselves; the 6.2 astra literals stay reachable', () => {
    const store = makeStore();
    expect(store.resolveModelInput('gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(store.resolveModelInput('gpt-6.3-astra[1m]')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('GPT-6.3-ASTRA[1M]')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('gpt-6.2-astra')).toBe('gpt-6.2-astra');
    expect(store.resolveModelInput('gpt-6.2-astra[1m]')).toBe('gpt-6.2-astra[1m]');
  });

  it('static aliases win over the llmux catalog rows that advertise `astra` / `gpt-6.3`', () => {
    // Live scenario: llmux advertises `gpt-6.3` on the bare 272k id. The
    // shorthand must still land on the `[1m]` row.
    modelCatalog.__testSeed([ASTRA_1M_CATALOG_ROW, ASTRA_CATALOG_ROW]);
    const store = makeStore();
    expect(store.resolveModelInput('astra')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('gpt-6.3')).toBe('gpt-6.3-astra[1m]');
    expect(store.resolveModelInput('gpt-6.3-astra')).toBe('gpt-6.3-astra');
  });

  it('coerce round-trips both literal ids; shorthands fall back to the default', () => {
    expect(coerceToAvailableModel('gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(coerceToAvailableModel('GPT-6.3-ASTRA')).toBe('gpt-6.3-astra');
    expect(coerceToAvailableModel('gpt-6.3-astra[1m]')).toBe('gpt-6.3-astra[1m]');
    expect(coerceToAvailableModel('GPT-6.3-ASTRA[1M]')).toBe('gpt-6.3-astra[1m]');
    // coerce does NOT consult MODEL_ALIASES.
    expect(coerceToAvailableModel('gpt-6.3')).toBe(DEFAULT_MODEL);
    expect(coerceToAvailableModel('astra')).toBe(DEFAULT_MODEL);
  });

  it('renders the curated display labels for both ids', () => {
    const store = makeStore();
    expect(store.getModelDisplayName('gpt-6.3-astra')).toBe('GPT-6.3 Astra (272k)');
    expect(store.getModelDisplayName('gpt-6.3-astra[1m]')).toBe('GPT-6.3 Astra (1M)');
    // The 6.2 astra labels are unchanged.
    expect(store.getModelDisplayName('gpt-6.2-astra')).toBe('GPT-6.2 Astra (272k)');
    expect(store.getModelDisplayName('gpt-6.2-astra[1m]')).toBe('GPT-6.2 Astra (1M)');
  });
});

describe('gpt-6.3-astra — canonical profile', () => {
  it('bare gpt-6.3-astra is a DECLARED policy row: 272k / 249k / 240k', () => {
    expect(CANONICAL_MODEL_IDS).toContain('gpt-6.3-astra');
    expect(resolveModelProfile('gpt-6.3-astra')).toEqual({
      modelId: 'gpt-6.3-astra',
      contextWindow: 272_000,
      sdkBlockingLimit: 249_000,
      autoCompactTokens: 240_000,
      compactHeadroom: DEFAULT_COMPACT_HEADROOM,
    });
  });

  it('bare id matches the gpt-6.2-astra row (same 272k catalog window)', () => {
    const p = resolveModelProfile('gpt-6.3-astra');
    const t = resolveModelProfile('gpt-6.2-astra');
    expect([p.contextWindow, p.sdkBlockingLimit, p.autoCompactTokens]).toEqual([
      t.contextWindow,
      t.sdkBlockingLimit,
      t.autoCompactTokens,
    ]);
  });

  it('[1m] id derives the shared GPT 1M profile (no canonical row), like 6.2', () => {
    expect(CANONICAL_MODEL_IDS).not.toContain('gpt-6.3-astra[1m]');
    const p = resolveModelProfile('gpt-6.3-astra[1m]');
    expect([p.contextWindow, p.sdkBlockingLimit, p.autoCompactTokens]).toEqual([1_000_000, 977_000, 600_000]);
    const ref = resolveModelProfile('gpt-6.2-astra[1m]');
    expect([p.contextWindow, p.sdkBlockingLimit, p.autoCompactTokens]).toEqual([
      ref.contextWindow,
      ref.sdkBlockingLimit,
      ref.autoCompactTokens,
    ]);
  });

  it('registry delegates resolve the same numbers', () => {
    expect(resolveContextWindow('gpt-6.3-astra')).toBe(272_000);
    expect(resolveAutoCompactTokens('gpt-6.3-astra')).toBe(240_000);
    expect(resolveContextWindow('gpt-6.3-astra[1m]')).toBe(1_000_000);
    expect(resolveAutoCompactTokens('gpt-6.3-astra[1m]')).toBe(600_000);
  });

  it('declared trigger is reachable — not clamped by the session policy', () => {
    // 249,000 − 9,000 headroom = 240,000.
    expect(safeMaxAutoCompactTokens('gpt-6.3-astra')).toBe(240_000);
  });

  it('no family rule matches gpt-6.3 — the declared row is what sizes it', () => {
    for (const id of ['gpt-6.3-astra', 'gpt-6.3-astra[1m]', 'gpt-6.3']) {
      expect(isGpt6Model(id)).toBe(false);
      expect(isGpt56Model(id)).toBe(false);
      expect(isNativeOneMModel(id)).toBe(false);
    }
  });

  it('compatibility tier accepts the bare id and has no opinion on the [1m] id', () => {
    expect(resolveModelInputCompatibility('gpt-6.3-astra')).toEqual({ modelId: 'gpt-6.3-astra' });
    expect(resolveModelInputCompatibility('gpt-6.3-astra[1m]')).toBeNull();
  });
});

describe('gpt-6.3-astra — model-registry pricing', () => {
  it('$8 in / $40 out / $0.40 cache-read, no cache-write charge, for the id, its [1m] twin and bare gpt-6.3', () => {
    for (const id of ['gpt-6.3-astra', 'gpt-6.3-astra[1m]', 'gpt-6.3']) {
      expect(hasModelPricing(id)).toBe(true);
      const spec = getModelSpec(id);
      expect([
        spec.pricing.inputPerMTok,
        spec.pricing.outputPerMTok,
        spec.pricing.cacheReadPerMTok,
        spec.pricing.cache5minWritePerMTok,
        spec.pricing.cache1hrWritePerMTok,
      ]).toEqual([8, 40, 0.4, 0, 0]);
      expect(spec.contextWindow).toBe(272_000);
      expect(spec.maxOutput).toBe(128_000);
    }
  });

  it('every spelling hits the same row — no broader gpt-6 pattern wins first', () => {
    const row = getModelSpec('gpt-6.3-astra');
    expect(getModelSpec('gpt-6.3-astra[1m]')).toBe(row);
    expect(getModelSpec('gpt-6.3')).toBe(row);
    // `gpt-6.3[1m]` contains no row pattern; only its own exact alias prices it.
    expect(getModelSpec('gpt-6.3[1m]')).toBe(row);
    // OpenAI prices its API-only healthcare configuration like the base model.
    expect(getModelSpec('gpt-6.3-astra-healthcare')).toBe(row);
    for (const older of ['gpt-6-astra', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol']) {
      expect(getModelSpec(older)).not.toBe(row);
    }
  });

  it('does not price ids that only share the gpt-6.3 prefix (llmux sends them to the codex fallback)', () => {
    // 6.3 ships only Astra. A future 6.3 tier, or a different generation that
    // starts with the same characters, must not inherit the astra card.
    for (const id of ['gpt-6.3-sol', 'gpt-6.3-luna', 'gpt-6.30-sol', 'gpt-6.31']) {
      expect(hasModelPricing(id)).toBe(false);
      expect(findModelPricing(id)).toBeNull();
      expect(getModelSpec(id)).not.toBe(getModelSpec('gpt-6.3-astra'));
    }
  });

  it('prices one million of each token class; cache creation costs nothing', () => {
    expect(calculateTokenCost('gpt-6.3-astra', 1e6, 1e6, 1e6, 1e6)).toBeCloseTo(8 + 40 + 0.4, 6);
    expect(calculateTokenCost('gpt-6.3-astra[1m]', 1e6, 1e6, 1e6, 1e6)).toBeCloseTo(8 + 40 + 0.4, 6);
    expect(calculateTokenCost('gpt-6.3', 1e6, 1e6, 1e6, 1e6)).toBeCloseTo(8 + 40 + 0.4, 6);
    expect(calculateTokenCost('gpt-6.3[1m]', 1e6, 1e6, 1e6, 1e6)).toBeCloseTo(8 + 40 + 0.4, 6);
  });

  it('the price picker sees a registry row, not the Sonnet fallback', () => {
    expect(findModelPricing('gpt-6.3-astra')?.inputPerMTok).toBe(8);
    expect(findModelPricing('gpt-6.3-astra[1m]')?.outputPerMTok).toBe(40);
    expect(findModelPricing('gpt-6.3')?.cacheReadPerMTok).toBe(0.4);
    expect(findModelPricing('gpt-6.3[1m]')?.inputPerMTok).toBe(8);
    expect(hasModelPricing('gpt-6.3[1m]')).toBe(true);
  });

  it('does not shadow the older astra / sol / terra rows', () => {
    expect(getModelSpec('gpt-6-astra').pricing.inputPerMTok).toBe(10);
    expect(getModelSpec('gpt-6-astra[1m]').pricing.inputPerMTok).toBe(10);
    expect(getModelSpec('gpt-6.2-astra[1m]').pricing.inputPerMTok).toBe(8);
    expect(getModelSpec('gpt-6.2-sol').pricing.inputPerMTok).toBe(2);
    expect(getModelSpec('gpt-6.1-terra').pricing.inputPerMTok).toBe(1);
    expect(getModelSpec('gpt-5.6-sol').pricing.inputPerMTok).toBe(5);
  });

  it('host pricing resolves the llmux `astra` / `gpt-6.3` aliases to the row', () => {
    // The SDK reports llmux models under their aliases; the host resolves
    // them through the catalog and prices them with this table.
    modelCatalog.__testSeed([ASTRA_1M_CATALOG_ROW, ASTRA_CATALOG_ROW]);
    const p = createHostPricing(modelCatalog);
    for (const id of ['astra', 'gpt-6.3', 'gpt-6.3-astra', 'gpt-6.3-astra[1m]']) {
      expect(p.hostPriced(id)).toBe(true);
      expect(p.calculateTokenCost(id, 1e6, 1e6, 1e6, 0)).toBeCloseTo(8 + 40 + 0.4, 6);
      expect(p.calculateTokenCost(id, 0, 0, 0, 1e6)).toBe(0);
    }
  });
});

describe('gpt-6.3-astra — persistent effort (llmux #349)', () => {
  it('every model menu offers persistent: astra runs Codex mode, the others run it themselves', () => {
    modelCatalog.__testSeed([
      ASTRA_1M_CATALOG_ROW,
      ASTRA_CATALOG_ROW,
      {
        id: 'gpt-6.2-astra[1m]',
        aliases: [],
        name: 'GPT-6.2-Astra [1M]',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        max_context: 1_000_000,
        group: 'codex',
      },
    ]);
    expect(effortMenuFor('gpt-6.3-astra[1m]')).toContain('persistent');
    expect(clampEffortToModel('gpt-6.3-astra[1m]', 'persistent')).toBe('persistent');
    expect(clampEffortToModel('gpt-6.3-astra', 'persistent')).toBe('persistent');
    expect(clampEffortToModel('gpt-6.2-astra[1m]', 'persistent')).toBe('persistent');
    expect(effortMenuFor('gpt-6.2-astra[1m]')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
      'persistent',
    ]);
    // A model the catalog does not know keeps it too (the SDK levels plus persistent).
    expect(clampEffortToModel('claude-opus-4-7', 'persistent')).toBe('persistent');
    expect(clampEffortToModel('claude-opus-4-7', 'ultra')).toBe('max');
  });
});

describe('persistent on every model — the SDK effort it runs at (2026-12-14)', () => {
  it('a level outside the SDK five runs as the strongest SDK level the model takes; Codex mode only where listed', () => {
    modelCatalog.__testSeed([
      ASTRA_1M_CATALOG_ROW,
      {
        id: 'grok-4.5',
        aliases: [],
        name: 'Grok 4.5',
        efforts: ['low', 'medium', 'high'],
        max_context: 500_000,
        group: 'grok',
      },
    ]);
    expect(sdkEffortForModel('claude-opus-4-7', 'persistent')).toBe('max');
    expect(sdkEffortForModel('grok-4.5', 'persistent')).toBe('high');
    expect(sdkEffortForModel('gpt-6.3-astra[1m]', 'persistent')).toBe('max');
    expect(sdkEffortForModel('gpt-6.3-astra[1m]', 'ultra')).toBe('max');
    expect(sdkEffortForModel('grok-4.5', 'xhigh')).toBe('high');
    expect(sdkEffortForModel('claude-opus-4-7', 'xhigh')).toBe('xhigh');
    expect(runsPersistentNatively('gpt-6.3-astra[1m]')).toBe(true);
    expect(runsPersistentNatively('grok-4.5')).toBe(false);
    expect(runsPersistentNatively('claude-opus-4-7')).toBe(false);
  });
});
