import { describe, expect, it } from 'vitest';
import {
  calculateTokenCost,
  classifyOneMUnavailable,
  FALLBACK_CONTEXT_WINDOW,
  getModelPricing,
  getModelSpec,
  hasModelPricing,
  hasOneMSuffix,
  isNativeOneMModel,
  isOneMContextUnavailableSignal,
  ONE_M_SUFFIX_RE,
  PRICING_VERSION,
  resolveContextWindow,
  stripOneMSuffix,
} from '../model-registry';

describe('model-registry', () => {
  describe('PRICING_VERSION', () => {
    it('should be 2026-12-22 (claude-opus-5-6 / claude-sonnet-5-6 rows)', () => {
      expect(PRICING_VERSION).toBe('2026-12-22');
    });
  });

  describe('getModelSpec', () => {
    it('returns Fable 5 spec (double opus pricing, 1M context, 128k out)', () => {
      const spec = getModelSpec('claude-fable-5');
      expect(spec.pricing.inputPerMTok).toBe(10);
      expect(spec.pricing.outputPerMTok).toBe(50);
      expect(spec.pricing.cacheReadPerMTok).toBe(1);
      expect(spec.pricing.cache5minWritePerMTok).toBe(12.5);
      expect(spec.pricing.cache1hrWritePerMTok).toBe(20);
      expect(spec.contextWindow).toBe(1_000_000);
      expect(spec.maxOutput).toBe(128_000);
    });

    // Official first-party rates (claude-api reference, 2026-09-25), the same the
    // Agent SDK prices its result `modelUsage` with — fitted from dev records:
    // opus-5-5 4/20/0.2/5, fable-5-1 10/50/0.25/12.5 (max rel. error 1.4% / 0%).
    it('returns Opus 5.5 spec — not the Opus 5 rates its id also contains', () => {
      for (const id of ['claude-opus-5-5', 'claude-opus-5-5[1m]']) {
        const p = getModelSpec(id).pricing;
        expect([
          p.inputPerMTok,
          p.outputPerMTok,
          p.cacheReadPerMTok,
          p.cache5minWritePerMTok,
          p.cache1hrWritePerMTok,
        ]).toEqual([4, 20, 0.2, 5, 8]);
      }
      expect(getModelSpec('claude-opus-5').pricing.inputPerMTok).toBe(5);
    });

    it('returns Fable 5.1 spec — cache reads at $0.25, not Fable 5’s $1', () => {
      const p = getModelSpec('claude-fable-5-1').pricing;
      expect([
        p.inputPerMTok,
        p.outputPerMTok,
        p.cacheReadPerMTok,
        p.cache5minWritePerMTok,
        p.cache1hrWritePerMTok,
      ]).toEqual([10, 50, 0.25, 12.5, 20]);
      expect(getModelSpec('claude-fable-5').pricing.cacheReadPerMTok).toBe(1);
    });

    it('returns Fable 5.2 spec — its own cheaper row, not the Fable 5 rates its id also contains', () => {
      for (const id of ['claude-fable-5-2', 'claude-fable-5-2[1m]']) {
        const p = getModelSpec(id).pricing;
        expect([
          p.inputPerMTok,
          p.outputPerMTok,
          p.cacheReadPerMTok,
          p.cache5minWritePerMTok,
          p.cache1hrWritePerMTok,
        ]).toEqual([8, 40, 0.2, 10, 16]);
      }
    });

    it('returns Opus 4.7 spec', () => {
      const spec = getModelSpec('claude-opus-4-7');
      expect(spec.pricing.inputPerMTok).toBe(5);
      expect(spec.pricing.outputPerMTok).toBe(25);
      expect(spec.pricing.cacheReadPerMTok).toBe(0.5);
      expect(spec.pricing.cache5minWritePerMTok).toBe(6.25);
      expect(spec.pricing.cache1hrWritePerMTok).toBe(10);
      expect(spec.contextWindow).toBe(1_000_000);
      expect(spec.maxOutput).toBe(128_000);
    });

    it('returns Opus 4.6 spec', () => {
      const spec = getModelSpec('claude-opus-4-6-20250414');
      expect(spec.pricing.inputPerMTok).toBe(5);
      expect(spec.pricing.outputPerMTok).toBe(25);
      expect(spec.pricing.cacheReadPerMTok).toBe(0.5);
      expect(spec.pricing.cache5minWritePerMTok).toBe(6.25);
      expect(spec.pricing.cache1hrWritePerMTok).toBe(10);
      expect(spec.contextWindow).toBe(1_000_000);
      expect(spec.maxOutput).toBe(128_000);
    });

    it('returns Sonnet 4.6 spec', () => {
      const spec = getModelSpec('claude-sonnet-4-6-20250414');
      expect(spec.pricing.inputPerMTok).toBe(3);
      expect(spec.pricing.outputPerMTok).toBe(15);
      expect(spec.contextWindow).toBe(1_000_000);
      expect(spec.maxOutput).toBe(64_000);
    });

    it('returns Haiku 4.5 spec', () => {
      const spec = getModelSpec('claude-haiku-4-5-20250414');
      expect(spec.pricing.inputPerMTok).toBe(1);
      expect(spec.pricing.outputPerMTok).toBe(5);
      expect(spec.contextWindow).toBe(200_000);
    });

    // llmux models outside the claude group are priced by THIS table
    // (host-pricing.ts), never by the SDK — so a missing row means the Sonnet
    // fallback ($3 / $15 / $0.30 / $3.75) is booked for them. Rates per llmux
    // src/pricing.rs; cache writes stay 0 because neither the codex nor the
    // grok wire reports cache-creation tokens.
    it.each([
      ['gpt-6-sol', [2, 10, 0.2, 0, 0]],
      ['gpt-6-sol[1m]', [2, 10, 0.2, 0, 0]],
      ['gpt-6-luna', [0.1, 0.5, 0.01, 0, 0]],
      ['gpt-6-luna[1m]', [0.1, 0.5, 0.01, 0, 0]],
      ['gpt-6.1-terra', [1, 5, 0.05, 0, 0]],
      ['gpt-6.1-terra[1m]', [1, 5, 0.05, 0, 0]],
      ['gpt-6.2-sol', [2, 10, 0.1, 0, 0]],
      ['gpt-6.2-sol[1m]', [2, 10, 0.1, 0, 0]],
      ['gpt-6.2-astra', [8, 40, 0.4, 0, 0]],
      ['gpt-6.2-astra[1m]', [8, 40, 0.4, 0, 0]],
      ['gpt-6.3-astra', [8, 40, 0.4, 0, 0]],
      ['gpt-6.3-astra[1m]', [8, 40, 0.4, 0, 0]],
      // llmux's generation alias for gpt-6.3-astra (6.3 ships only astra).
      ['gpt-6.3', [8, 40, 0.4, 0, 0]],
      ['grok-4.7', [2, 6, 0.5, 0, 0]],
      ['grok-4.7[1m]', [2, 6, 0.5, 0, 0]],
      // The Grok Build subscription id shares the grok-4.7 row by substring.
      ['grok-4.7-build-fast', [2, 6, 0.5, 0, 0]],
      ['grok-4.6', [2, 6, 0.5, 0, 0]],
      ['grok-4.5', [2, 6, 0.3, 0, 0]],
    ] as const)('prices host-priced llmux model %s at its own row, not the Sonnet fallback', (id, rates) => {
      expect(hasModelPricing(id)).toBe(true);
      const p = getModelSpec(id).pricing;
      expect([
        p.inputPerMTok,
        p.outputPerMTok,
        p.cacheReadPerMTok,
        p.cache5minWritePerMTok,
        p.cache1hrWritePerMTok,
      ]).toEqual(rates);
    });

    it('the gen-6 sol row does not swallow gpt-6.1-sol, and astra keeps its own row', () => {
      // `gpt-6-sol` is not a substring of `gpt-6.1-sol` (`gpt-6-` vs `gpt-6.`).
      expect(getModelSpec('gpt-6.1-sol').pricing.cacheReadPerMTok).toBe(0.1);
      expect(getModelSpec('gpt-6-astra').pricing.inputPerMTok).toBe(10);
      expect(getModelSpec('gpt-6-astra[1m]').pricing.inputPerMTok).toBe(10);
    });

    it('the gen-6 rows do not swallow gpt-6.2 ids (`gpt-6-` vs `gpt-6.`), nor 6.2 the older ids', () => {
      // Before the 6.2 rows these ids matched nothing and fell to the Sonnet fallback.
      expect(getModelSpec('gpt-6.2-sol').pricing.cacheReadPerMTok).toBe(0.1);
      expect(getModelSpec('gpt-6.2-astra').pricing.inputPerMTok).toBe(8);
      expect(getModelSpec('gpt-6-astra').pricing.inputPerMTok).toBe(10);
      expect(getModelSpec('gpt-6-sol').pricing.cacheReadPerMTok).toBe(0.2);
      expect(getModelSpec('gpt-6.1-sol').pricing.inputPerMTok).toBe(2);
    });

    it('returns fallback for unknown model', () => {
      const spec = getModelSpec('gpt-99-turbo');
      expect(spec.pricing.inputPerMTok).toBe(3);
      expect(spec.pricing.outputPerMTok).toBe(15);
      expect(spec.contextWindow).toBe(200_000);
    });

    it('returns fallback for undefined', () => {
      const spec = getModelSpec(undefined);
      expect(spec.pricing.inputPerMTok).toBe(3);
    });
  });

  describe('calculateTokenCost', () => {
    it('calculates Opus 4.7 cost correctly', () => {
      const cost = calculateTokenCost('claude-opus-4-7', 1_000_000, 1_000_000, 1_000_000, 1_000_000);
      expect(cost).toBeCloseTo(36.75, 2);
    });

    it('calculates Opus 4.6 cost correctly', () => {
      // 1M input + 1M output + 1M cache read + 1M cache create
      const cost = calculateTokenCost('claude-opus-4-6-20250414', 1_000_000, 1_000_000, 1_000_000, 1_000_000);
      // 5 + 25 + 0.5 + 6.25 = 36.75
      expect(cost).toBeCloseTo(36.75, 2);
    });

    it('calculates Sonnet 4.6 cost correctly', () => {
      const cost = calculateTokenCost('claude-sonnet-4-6-20250414', 1_000_000, 1_000_000, 0, 0);
      // 3 + 15 = 18
      expect(cost).toBeCloseTo(18, 2);
    });

    it('calculates Sonnet 4.6 cost with cache read and 5-min cache write tiers', () => {
      const cost = calculateTokenCost('claude-sonnet-4-6-20250514', 1_000_000, 100_000, 500_000, 50_000);
      // input: 1M/1M * 3 = 3
      // output: 100k/1M * 15 = 1.5
      // cacheRead: 500k/1M * 0.3 = 0.15
      // cacheCreate: 50k/1M * 3.75 = 0.1875
      expect(cost).toBeCloseTo(3 + 1.5 + 0.15 + 0.1875, 4);
    });

    it('uses fallback for unknown model', () => {
      const cost = calculateTokenCost('unknown-model', 1_000_000, 0, 0, 0);
      // Sonnet-tier fallback: $3 per 1M input
      expect(cost).toBeCloseTo(3, 2);
    });

    it('handles zero tokens', () => {
      expect(calculateTokenCost('claude-opus-4-6', 0, 0, 0, 0)).toBe(0);
    });
  });

  describe('backward compatibility', () => {
    it('getModelPricing returns pricing spec', () => {
      const pricing = getModelPricing('claude-opus-4-6-20250414');
      expect(pricing.inputPerMTok).toBe(5);
      expect(pricing.cache5minWritePerMTok).toBe(6.25);
    });
  });

  // --- 1M variant helpers (Issue #656) ---

  describe('ONE_M_SUFFIX_RE', () => {
    it('matches trailing [1m] case-insensitively', () => {
      expect(ONE_M_SUFFIX_RE.test('claude-opus-4-7[1m]')).toBe(true);
      expect(ONE_M_SUFFIX_RE.test('claude-opus-4-6[1M]')).toBe(true);
    });

    it('does not match when suffix is absent or not trailing', () => {
      expect(ONE_M_SUFFIX_RE.test('claude-opus-4-7')).toBe(false);
      expect(ONE_M_SUFFIX_RE.test('claude-opus-4-7[1m]-extra')).toBe(false);
    });
  });

  describe('hasOneMSuffix', () => {
    it('returns true for lowercase [1m] suffix', () => {
      expect(hasOneMSuffix('claude-opus-4-7[1m]')).toBe(true);
      expect(hasOneMSuffix('claude-opus-4-6[1m]')).toBe(true);
    });

    it('returns true for uppercase [1M] suffix', () => {
      expect(hasOneMSuffix('claude-opus-4-7[1M]')).toBe(true);
    });

    it('returns false for bare model ids', () => {
      expect(hasOneMSuffix('claude-opus-4-7')).toBe(false);
      expect(hasOneMSuffix('claude-sonnet-4-6')).toBe(false);
      expect(hasOneMSuffix('claude-haiku-4-5-20251001')).toBe(false);
    });
  });

  describe('stripOneMSuffix', () => {
    it('removes the [1m] suffix when present', () => {
      expect(stripOneMSuffix('claude-opus-4-7[1m]')).toBe('claude-opus-4-7');
      expect(stripOneMSuffix('claude-opus-4-6[1m]')).toBe('claude-opus-4-6');
    });

    it('removes the uppercase [1M] suffix', () => {
      expect(stripOneMSuffix('claude-opus-4-7[1M]')).toBe('claude-opus-4-7');
    });

    it('returns input unchanged when no suffix is present', () => {
      expect(stripOneMSuffix('claude-opus-4-7')).toBe('claude-opus-4-7');
      expect(stripOneMSuffix('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
    });
  });

  describe('isNativeOneMModel', () => {
    it('returns true for fable-5 on the bare id (no suffix needed)', () => {
      expect(isNativeOneMModel('claude-fable-5')).toBe(true);
    });

    it('returns false for opus/sonnet/haiku (suffix-gated or 200k)', () => {
      expect(isNativeOneMModel('claude-opus-4-8')).toBe(false);
      expect(isNativeOneMModel('claude-sonnet-4-6')).toBe(false);
      expect(isNativeOneMModel('claude-haiku-4-5-20251001')).toBe(false);
    });
  });

  describe('resolveContextWindow', () => {
    it('returns 1_000_000 for bare claude-fable-5 (native 1M, no [1m] suffix)', () => {
      // The whole point of the Fable wiring: 1M on the bare id, no suffix and
      // no beta header — unlike the opus [1m] opt-in below.
      expect(resolveContextWindow('claude-fable-5')).toBe(1_000_000);
    });

    it('returns 1_000_000 for [1m] variants (opus-4-7, opus-4-6)', () => {
      expect(resolveContextWindow('claude-opus-4-7[1m]')).toBe(1_000_000);
      expect(resolveContextWindow('claude-opus-4-6[1m]')).toBe(1_000_000);
    });

    it('returns FALLBACK_CONTEXT_WINDOW (200k) for bare opus-4-7 / opus-4-6', () => {
      // Suffix-is-SSOT: bare ids resolve to 200k even for base specs that were 1M.
      expect(resolveContextWindow('claude-opus-4-7')).toBe(FALLBACK_CONTEXT_WINDOW);
      expect(resolveContextWindow('claude-opus-4-6')).toBe(FALLBACK_CONTEXT_WINDOW);
    });

    it('returns 200k for bare sonnet-4-6 (explicit SSOT check)', () => {
      // Regression guard — spec D5: sonnet-4-6 without [1m] is 200k, full stop.
      expect(resolveContextWindow('claude-sonnet-4-6')).toBe(200_000);
    });

    it('returns 200k for haiku-4-5 and opus-4-5', () => {
      expect(resolveContextWindow('claude-haiku-4-5-20251001')).toBe(200_000);
      expect(resolveContextWindow('claude-opus-4-5-20251101')).toBe(200_000);
    });

    it('returns FALLBACK_CONTEXT_WINDOW for undefined input', () => {
      expect(resolveContextWindow(undefined)).toBe(FALLBACK_CONTEXT_WINDOW);
    });

    it('FALLBACK_CONTEXT_WINDOW is 200_000', () => {
      expect(FALLBACK_CONTEXT_WINDOW).toBe(200_000);
    });
  });

  // --- Issue #661: 1M context unavailable signal detection ---

  describe('isOneMContextUnavailableSignal', () => {
    it('matches HTTP 429 Extra Usage rewrite', () => {
      // SDK rewrites a 429 with body mentioning 1m context into this text.
      const text =
        'API Error: Extra usage is required for 1M context · run /extra-usage to enable, or /model to switch to standard context';
      expect(isOneMContextUnavailableSignal(text)).toBe(true);
    });

    it('matches 400 "long context beta not yet available for this subscription"', () => {
      const text =
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"The long context beta is not yet available for this subscription."}}';
      expect(isOneMContextUnavailableSignal(text)).toBe(true);
    });

    it('matches 400 "incompatible with the long context beta header"', () => {
      const text =
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"This authentication style is incompatible with the long context beta header."}}';
      expect(isOneMContextUnavailableSignal(text)).toBe(true);
    });

    it('does NOT match "prompt is too long" (different error class)', () => {
      const text = 'API Error: 400 prompt is too long: 1500000 tokens > 1000000 maximum';
      expect(isOneMContextUnavailableSignal(text)).toBe(false);
    });

    it('does NOT match empty string', () => {
      expect(isOneMContextUnavailableSignal('')).toBe(false);
    });
  });

  // --- Issue #661 follow-up: kind classifier for accurate user remediation ---

  describe('classifyOneMUnavailable', () => {
    it('classifies 429 Extra Usage as entitlement', () => {
      const text = 'API Error: Extra usage is required for 1M context · run /extra-usage to enable';
      expect(classifyOneMUnavailable(text)).toBe('entitlement');
    });

    it('classifies 400 "not yet available for this subscription" as entitlement', () => {
      const text =
        'API Error: 400 {"error":{"message":"The long context beta is not yet available for this subscription."}}';
      expect(classifyOneMUnavailable(text)).toBe('entitlement');
    });

    it('classifies 400 "incompatible with the long context beta header" as auth', () => {
      const text =
        'API Error: 400 {"error":{"message":"This authentication style is incompatible with the long context beta header."}}';
      expect(classifyOneMUnavailable(text)).toBe('auth');
    });

    it('classifies bare "long context beta" mention as auth (safer default)', () => {
      // Residual phrase without a more specific match — steer to operator,
      // not billing.
      const text = 'API Error: 400 long context beta header rejected';
      expect(classifyOneMUnavailable(text)).toBe('auth');
    });

    it('returns none for unrelated errors', () => {
      expect(classifyOneMUnavailable('API Error: 500 internal server error')).toBe('none');
      expect(classifyOneMUnavailable('')).toBe('none');
    });
  });
});
