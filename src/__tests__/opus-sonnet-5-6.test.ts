/**
 * Locks the Opus 5.6 / Sonnet 5.6 wiring, added 2026-12-22.
 *
 * Anthropic released `claude-opus-5-6` and `claude-sonnet-5-6` on 2026-12-21
 * (platform release notes; same prices as Opus 5.5 / Sonnet 5.5, 1M context,
 * 128k output, efforts low…max). Claude Code 2.1.354 resolves `opus` and
 * `sonnet` to them, and llmux moves its own `opus` / `sonnet` aliases to the
 * `[1m]` rows in the same sweep, so the bot's shorthands must agree.
 *
 * Load-bearing contracts:
 *   1. `opus` / `opus[1m]` / `opus-5-6*` select `claude-opus-5-6[1m]`;
 *      `sonnet` / `sonnet[1m]` / `sonnet-5-6*` select `claude-sonnet-5-6[1m]`.
 *      DEFAULT_MODEL follows `opus`. `opus-5-5*`, `sonnet-5-5*`, `opus-5*`,
 *      `fable*` and `haiku*` do not move, and every older id stays selectable
 *      (#656).
 *   2. OPUS_DEFAULT_MIGRATION_TARGET stays on Opus 5.5 — moving it would make
 *      the target-aware boot marker re-run and rewrite every stored opus
 *      default (an owner decision, not part of a model sweep).
 *   3. The two `[1m]` ids are declared Claude 1M policy rows (1M / 977k /
 *      750k). The bare ids keep the bare-5.x 200k contract (no row).
 *   4. Own price rows — Opus 5.6 $4 / $20 / $0.20 / $5 / $8, Sonnet 5.6 $2 /
 *      $10 / $0.10 / $2.50 / $4 — for the bare, `[1m]` and dated ids, ahead of
 *      `opus-5` (Opus 5's $5 / $25 / $0.50) and the Sonnet fallback.
 *   5. Opus 5.6 and Sonnet 5.6 cannot turn thinking off: the API refuses
 *      `thinking: {type: 'disabled'}` (and `between_tools`) with a 400 for both
 *      (measured through llmux 2026-12-22; Sonnet 5.5 still takes
 *      `between_tools`, and the CLI keeps translating `disabled` for the 5.5 /
 *      Fable / Haiku ids). Every place that turns thinking off sends adaptive
 *      thinking with nothing shown and effort `low` (unless the caller chose an
 *      effort) for them instead — Anthropic's migration advice.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdkQuery = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, query: sdkQuery };
});

import { buildOneShotOptions } from '../agent-runtime/one-shot-options';
import { openVoiceDialog } from '../agent-runtime/voice-dialog';
import { buildThinkingOption } from '../claude-handler';
import { __TEST_ONLY_coerceModel, __TEST_ONLY_VALID_MODELS } from '../deploy/main-env-bootstrap';
import {
  CANONICAL_MODEL_IDS,
  canDisableThinking,
  DEFAULT_COMPACT_HEADROOM,
  resolveModelProfile,
  thinkingOffFor,
} from '../metrics/model-profile';
import { findModelRefusal } from '../metrics/model-refusal-rules';
import {
  calculateTokenCost,
  findModelPricing,
  getModelSpec,
  hasModelPricing,
  PRICING_VERSION,
} from '../metrics/model-registry';
import { modelCatalog } from '../model-catalog';
import { SPEND_CALC_VERSION } from '../session/agent-registry';
import { safeMaxAutoCompactTokens } from '../session/autocompact-policy';
import {
  AVAILABLE_MODELS,
  coerceToAvailableModel,
  DEFAULT_MODEL,
  MODEL_ALIASES,
  OPUS_DEFAULT_MIGRATION_TARGET,
  UserSettingsStore,
} from '../user-settings-store';

function makeStore(): UserSettingsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-sonnet-56-test-'));
  return new UserSettingsStore(dir);
}

const NEW_IDS = ['claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-sonnet-5-6', 'claude-sonnet-5-6[1m]'] as const;

afterEach(() => {
  modelCatalog.__testReset();
});

describe('Opus 5.6 / Sonnet 5.6 — release wiring', () => {
  it('lists the bare ids AND the `[1m]` opt-ins as selectable ids, keeping the 5.5 ids', () => {
    const models = AVAILABLE_MODELS as readonly string[];
    for (const id of NEW_IDS) expect(models).toContain(id);
    for (const id of ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-sonnet-5-5', 'claude-sonnet-5-5[1m]']) {
      expect(models).toContain(id);
    }
  });

  it('the import-lean bootstrap mirror lists the four ids too, and its default is Opus 5.6 [1m]', () => {
    for (const id of NEW_IDS) expect(__TEST_ONLY_VALID_MODELS.has(id)).toBe(true);
    expect(__TEST_ONLY_coerceModel('claude-sonnet-5-6[1m]')).toBe('claude-sonnet-5-6[1m]');
    expect(__TEST_ONLY_coerceModel('not-a-model')).toBe('claude-opus-5-6[1m]');
  });

  it('DEFAULT_MODEL follows `opus` to claude-opus-5-6[1m]', () => {
    expect(MODEL_ALIASES.opus).toBe('claude-opus-5-6[1m]');
    expect(DEFAULT_MODEL).toBe(MODEL_ALIASES.opus);
    expect(coerceToAvailableModel('nope')).toBe('claude-opus-5-6[1m]');
  });

  it('opus / opus[1m] / opus-5-6 / opus-5-6[1m] select claude-opus-5-6[1m]', () => {
    for (const alias of ['opus', 'opus[1m]', 'opus-5-6', 'opus-5-6[1m]']) {
      expect(MODEL_ALIASES[alias]).toBe('claude-opus-5-6[1m]');
    }
  });

  it('sonnet / sonnet[1m] / sonnet-5-6 / sonnet-5-6[1m] select claude-sonnet-5-6[1m]', () => {
    for (const alias of ['sonnet', 'sonnet[1m]', 'sonnet-5-6', 'sonnet-5-6[1m]']) {
      expect(MODEL_ALIASES[alias]).toBe('claude-sonnet-5-6[1m]');
    }
  });

  it('version-pinned shorthands and the other families do not move', () => {
    expect(MODEL_ALIASES['opus-5-5']).toBe('claude-opus-5-5[1m]');
    expect(MODEL_ALIASES['opus-5-5[1m]']).toBe('claude-opus-5-5[1m]');
    expect(MODEL_ALIASES['sonnet-5-5']).toBe('claude-sonnet-5-5[1m]');
    expect(MODEL_ALIASES['sonnet-5-5[1m]']).toBe('claude-sonnet-5-5[1m]');
    expect(MODEL_ALIASES['opus-5']).toBe('claude-opus-5');
    expect(MODEL_ALIASES['opus-5[1m]']).toBe('claude-opus-5[1m]');
    expect(MODEL_ALIASES.fable).toBe('claude-fable-5-2[1m]');
    expect(MODEL_ALIASES.haiku).toBe('claude-haiku-5-5[1m]');
    expect(MODEL_ALIASES['sonnet-4.6']).toBe('claude-sonnet-4-6');
  });

  it('resolveModelInput resolves the shorthands case- and whitespace-insensitively', () => {
    const store = makeStore();
    expect(store.resolveModelInput('opus')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('  OPUS[1M] ')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('opus-5-6')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('sonnet')).toBe('claude-sonnet-5-6[1m]');
    expect(store.resolveModelInput(' Sonnet-5-6[1M]')).toBe('claude-sonnet-5-6[1m]');
    expect(store.resolveModelInput('opus-5-5')).toBe('claude-opus-5-5[1m]');
    expect(store.resolveModelInput('sonnet-5-5')).toBe('claude-sonnet-5-5[1m]');
  });

  it('static aliases win over an llmux catalog row that advertises `opus` / `sonnet` on the bare ids', () => {
    modelCatalog.__testSeed([
      {
        id: 'claude-opus-5-6',
        aliases: ['opus'],
        name: 'Claude Opus 5.6',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        max_context: 1_000_000,
        group: 'claude',
      },
      {
        id: 'claude-sonnet-5-6',
        aliases: ['sonnet'],
        name: 'Claude Sonnet 5.6',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        max_context: 1_000_000,
        group: 'claude',
      },
    ]);
    const store = makeStore();
    expect(store.resolveModelInput('opus')).toBe('claude-opus-5-6[1m]');
    expect(store.resolveModelInput('sonnet')).toBe('claude-sonnet-5-6[1m]');
  });

  it('the literal ids are accepted as themselves and survive coercion', () => {
    const store = makeStore();
    for (const id of NEW_IDS) {
      expect(store.resolveModelInput(id)).toBe(id);
      expect(coerceToAvailableModel(id.toUpperCase())).toBe(id);
    }
  });

  it('renders the curated display labels', () => {
    const store = makeStore();
    expect(store.getModelDisplayName('claude-opus-5-6')).toBe('Opus 5.6');
    expect(store.getModelDisplayName('claude-opus-5-6[1m]')).toBe('Opus 5.6 (1M)');
    expect(store.getModelDisplayName('claude-sonnet-5-6')).toBe('Sonnet 5.6');
    expect(store.getModelDisplayName('claude-sonnet-5-6[1m]')).toBe('Sonnet 5.6 (1M)');
    expect(store.getModelDisplayName('claude-opus-5-5[1m]')).toBe('Opus 5.5 (1M)');
  });

  it('the stored-opus-default migration target stays on Opus 5.5 (owner decision)', () => {
    expect(OPUS_DEFAULT_MIGRATION_TARGET).toBe('claude-opus-5-5[1m]');
  });

  it('a refused gemini input suggests the current opus default', () => {
    expect(findModelRefusal('gemini-3.8-flash-high')?.suggestedModel).toBe('claude-opus-5-6[1m]');
  });
});

describe('Opus 5.6 / Sonnet 5.6 — canonical profile', () => {
  it.each([
    'claude-opus-5-6[1m]',
    'claude-sonnet-5-6[1m]',
  ])('%s is a declared Claude 1M row: 1M / 977k / 750k', (id) => {
    expect(CANONICAL_MODEL_IDS).toContain(id);
    expect(resolveModelProfile(id)).toEqual({
      modelId: id,
      contextWindow: 1_000_000,
      sdkBlockingLimit: 977_000,
      autoCompactTokens: 750_000,
      compactHeadroom: DEFAULT_COMPACT_HEADROOM,
    });
    expect(safeMaxAutoCompactTokens(id)).toBeGreaterThanOrEqual(750_000);
  });

  it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('bare %s keeps the bare-5.x 200k contract', (id) => {
    const p = resolveModelProfile(id);
    expect([p.contextWindow, p.sdkBlockingLimit, p.autoCompactTokens]).toEqual([200_000, 177_000, undefined]);
  });
});

describe('Opus 5.6 / Sonnet 5.6 — model-registry pricing', () => {
  const card = (id: string) => {
    const p = getModelSpec(id).pricing;
    return [p.inputPerMTok, p.outputPerMTok, p.cacheReadPerMTok, p.cache5minWritePerMTok, p.cache1hrWritePerMTok];
  };

  it('Opus 5.6: $4 / $20 / $0.20 / $5 / $8 for every spelling (not Opus 5’s $5 / $25 / $0.50)', () => {
    for (const id of ['claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-opus-5-6-20261221']) {
      expect(hasModelPricing(id)).toBe(true);
      expect(card(id)).toEqual([4, 20, 0.2, 5, 8]);
      expect(getModelSpec(id).maxOutput).toBe(128_000);
      expect(getModelSpec(id)).not.toBe(getModelSpec('claude-opus-5'));
    }
  });

  it('Sonnet 5.6: $2 / $10 / $0.10 / $2.50 / $4 for every spelling (not the Sonnet fallback)', () => {
    for (const id of ['claude-sonnet-5-6', 'claude-sonnet-5-6[1m]', 'claude-sonnet-5-6-20261221']) {
      expect(hasModelPricing(id)).toBe(true);
      expect(card(id)).toEqual([2, 10, 0.1, 2.5, 4]);
      expect(getModelSpec(id).maxOutput).toBe(128_000);
      expect(findModelPricing(id)?.cacheReadPerMTok).toBe(0.1);
    }
  });

  it('prices one million of each token class (cache creation at the 5-minute rate)', () => {
    expect(calculateTokenCost('claude-opus-5-6[1m]', 1e6, 1e6, 1e6, 1e6)).toBeCloseTo(4 + 20 + 0.2 + 5, 6);
    expect(calculateTokenCost('claude-sonnet-5-6[1m]', 1e6, 1e6, 1e6, 1e6)).toBeCloseTo(2 + 10 + 0.1 + 2.5, 6);
  });

  it('does not shadow the Opus 5.5 / Opus 5 / Sonnet 5.5 rows', () => {
    expect(card('claude-opus-5-5[1m]')).toEqual([4, 20, 0.2, 5, 8]);
    expect(card('claude-opus-5[1m]')).toEqual([5, 25, 0.5, 6.25, 10]);
    expect(card('claude-sonnet-5-5[1m]')).toEqual([2, 10, 0.1, 2.5, 4]);
    expect(getModelSpec('claude-opus-5-6')).not.toBe(getModelSpec('claude-opus-5-5'));
    expect(getModelSpec('claude-sonnet-5-6')).not.toBe(getModelSpec('claude-sonnet-5-5'));
  });

  it('PRICING_VERSION and SPEND_CALC_VERSION move so sealed spends are re-read', () => {
    expect(PRICING_VERSION).toBe('2026-12-22');
    expect(SPEND_CALC_VERSION).toBe(9);
  });
});

describe('Opus 5.6 / Sonnet 5.6 — thinking cannot be turned off', () => {
  it('canDisableThinking is false for every Opus 5.6 / Sonnet 5.6 spelling and true elsewhere', () => {
    for (const id of [
      'claude-sonnet-5-6',
      'claude-sonnet-5-6[1m]',
      'CLAUDE-SONNET-5-6[1M]',
      'claude-sonnet-5-6-20261221',
      'sonnet-5-6',
      'sonnet-5-6[1m]',
      // Claude Code >= 2.1.354 and llmux both resolve the bare aliases to the 5.6 models.
      'sonnet',
      'sonnet[1m]',
      'claude-opus-5-6',
      'claude-opus-5-6[1m]',
      'CLAUDE-OPUS-5-6[1M]',
      'claude-opus-5-6-20261221',
      'opus-5-6',
      'opus-5-6[1m]',
      'opus',
      'opus[1m]',
    ]) {
      expect(canDisableThinking(id), id).toBe(false);
    }
    for (const id of [
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'opus-5-5',
      'claude-opus-5[1m]',
      'claude-opus-5-60',
      'claude-sonnet-5-5[1m]',
      'claude-sonnet-5',
      'claude-sonnet-5-60',
      'claude-fable-5-2[1m]',
      'fable',
      'claude-haiku-5-5[1m]',
      'haiku',
      'gpt-6.3-astra[1m]',
      '',
      undefined,
    ]) {
      expect(canDisableThinking(id), String(id)).toBe(true);
    }
  });

  it('thinkingOffFor maps Opus 5.6 / Sonnet 5.6 to adaptive + omitted at effort low, every other model to disabled', () => {
    for (const id of ['claude-sonnet-5-6[1m]', 'claude-opus-5-6[1m]']) {
      expect(thinkingOffFor(id)).toEqual({ thinking: { type: 'adaptive', display: 'omitted' }, effort: 'low' });
    }
    expect(thinkingOffFor('claude-opus-5-5[1m]')).toEqual({ thinking: { type: 'disabled' } });
    expect(thinkingOffFor(undefined)).toEqual({ thinking: { type: 'disabled' } });
  });

  describe('buildOneShotOptions (titles, summaries, aux calls)', () => {
    const build = (model: string, effort?: string) =>
      buildOneShotOptions({ model, systemPrompt: 's', env: {}, logger: { warn: vi.fn() }, stderrLabel: 'T', effort })
        .extensions?.claudeCode;

    it('Sonnet 5.6: adaptive + omitted with effort low', () => {
      const cc = build('claude-sonnet-5-6[1m]');
      expect(cc?.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
      expect(cc?.effort).toBe('low');
    });

    it('Sonnet 5.6 with a caller effort keeps that effort', () => {
      expect(build('claude-sonnet-5-6[1m]', 'medium')?.effort).toBe('medium');
    });

    it('Opus 5.6 too: adaptive + omitted with effort low', () => {
      const cc = build('claude-opus-5-6[1m]');
      expect(cc?.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
      expect(cc?.effort).toBe('low');
    });

    it('Opus 5.5, Sonnet 5.5 and Haiku 5.5 still send disabled and no effort', () => {
      for (const model of ['claude-opus-5-5[1m]', 'claude-sonnet-5-5[1m]', 'claude-haiku-5-5[1m]']) {
        const cc = build(model);
        expect(cc?.thinking).toEqual({ type: 'disabled' });
        expect(cc?.effort).toBeUndefined();
      }
    });

    it('disableThinking: false still leaves thinking and effort to the SDK default', () => {
      const cc = buildOneShotOptions({
        model: 'claude-sonnet-5-6[1m]',
        systemPrompt: 's',
        env: {},
        logger: { warn: vi.fn() },
        stderrLabel: 'T',
        disableThinking: false,
      }).extensions?.claudeCode;
      expect(cc?.thinking).toBeUndefined();
      expect(cc?.effort).toBeUndefined();
    });
  });

  describe('voice dialog (phone calls)', () => {
    beforeEach(() => {
      sdkQuery.mockReset();
      sdkQuery.mockReturnValue({ interrupt: vi.fn(async () => {}), close: vi.fn() });
    });

    const optionsFor = (model: string, effort?: string) => {
      const dialog = openVoiceDialog({ model, systemPrompt: 's', env: {}, effort, tools: [] });
      dialog.close();
      return sdkQuery.mock.calls[0][0].options;
    };

    it('Sonnet 5.6: adaptive + omitted with effort low', () => {
      const options = optionsFor('claude-sonnet-5-6[1m]');
      expect(options.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
      expect(options.effort).toBe('low');
    });

    it('Sonnet 5.6 with a caller effort keeps that effort', () => {
      expect(optionsFor('claude-sonnet-5-6[1m]', 'high').effort).toBe('high');
    });

    it('Opus 5.6 too: adaptive + omitted with effort low', () => {
      const options = optionsFor('claude-opus-5-6[1m]');
      expect(options.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
      expect(options.effort).toBe('low');
    });

    it('Opus 5.5 still sends disabled and no effort', () => {
      const options = optionsFor('claude-opus-5-5[1m]');
      expect(options.thinking).toEqual({ type: 'disabled' });
      expect(options.effort).toBeUndefined();
    });
  });

  describe('buildThinkingOption (a user who turned thinking off)', () => {
    it('Opus 5.6 and Sonnet 5.6: adaptive + omitted instead of disabled', () => {
      expect(buildThinkingOption(false, false, 'claude-opus-5-6[1m]')).toEqual({
        type: 'adaptive',
        display: 'omitted',
      });
      expect(buildThinkingOption(false, true, 'claude-sonnet-5-6[1m]')).toEqual({
        type: 'adaptive',
        display: 'omitted',
      });
      expect(buildThinkingOption(false, false, 'claude-sonnet-5-6')).toEqual({ type: 'adaptive', display: 'omitted' });
    });

    it('other models (and no model) keep disabled; thinking on is unchanged', () => {
      expect(buildThinkingOption(false, false, 'claude-opus-5-5[1m]')).toEqual({ type: 'disabled' });
      expect(buildThinkingOption(false)).toEqual({ type: 'disabled' });
      expect(buildThinkingOption(true, true, 'claude-sonnet-5-6[1m]')).toEqual({
        type: 'adaptive',
        display: 'summarized',
      });
    });
  });
});
