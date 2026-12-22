/**
 * Locks the version-pinned 4.8 rows next to the floating "latest opus"
 * aliases: a new opus generation ships by flipping AVAILABLE_MODELS + the two
 * "latest opus" alias rows, and DEFAULT_MODEL (which follows `opus` since
 * 2026-11-19) inherits the pointer. Also pins the model-registry
 * spec for the 4.8 row and confirms the effort surface didn't shift at the
 * API boundary.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getModelSpec, resolveContextWindow } from '../metrics/model-registry';
import {
  AVAILABLE_MODELS,
  coerceToAvailableModel,
  DEFAULT_MODEL,
  EFFORT_LEVELS,
  MODEL_ALIASES,
  UserSettingsStore,
} from '../user-settings-store';

function makeStore(): UserSettingsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opus48-test-'));
  return new UserSettingsStore(dir);
}

describe('opus-4.8 — release wiring', () => {
  it('lists both 4.8 variants in AVAILABLE_MODELS', () => {
    expect(AVAILABLE_MODELS as readonly string[]).toContain('claude-opus-4-8');
    expect(AVAILABLE_MODELS as readonly string[]).toContain('claude-opus-4-8[1m]');
  });

  it('4.8 keeps its VERSION-PINNED aliases after `opus` rolled to Opus 5', () => {
    // The floating `opus` / `opus[1m]` aliases moved to Opus 5 on 2026-08-26.
    // The pinned rows are the whole point of having both kinds: a user who
    // explicitly chose 4.8 must not be rolled forward with them.
    expect(MODEL_ALIASES['opus-4.8']).toBe('claude-opus-4-8');
    expect(MODEL_ALIASES['opus-4.8[1m]']).toBe('claude-opus-4-8[1m]');
    expect(MODEL_ALIASES['opus[1m]']).toBe('claude-opus-5-6[1m]');
    // DEFAULT_MODEL rides the floating `opus` alias, never a pinned row.
    expect(DEFAULT_MODEL).toBe(MODEL_ALIASES.opus);
  });

  it('coerce normalises uppercase [1M] typo on the 4.8 variant', () => {
    // The other 4.8 round-trips are covered by the AVAILABLE_MODELS sweep
    // in user-settings-store.test.ts; this guards the suffix-case normaliser
    // specifically against the new variant.
    expect(coerceToAvailableModel('claude-opus-4-8[1M]')).toBe('claude-opus-4-8[1m]');
  });

  it('renders curated display labels for both 4.8 variants', () => {
    const store = makeStore();
    expect(store.getModelDisplayName('claude-opus-4-8')).toBe('Opus 4.8');
    expect(store.getModelDisplayName('claude-opus-4-8[1m]')).toBe('Opus 4.8 (1M)');
  });
});

describe('opus-4.8 — model-registry pricing + context', () => {
  it('returns opus-tier pricing for claude-opus-4-8', () => {
    const spec = getModelSpec('claude-opus-4-8');
    expect(spec.pricing.inputPerMTok).toBe(5);
    expect(spec.pricing.outputPerMTok).toBe(25);
    expect(spec.pricing.cacheReadPerMTok).toBe(0.5);
    expect(spec.pricing.cache5minWritePerMTok).toBe(6.25);
    expect(spec.pricing.cache1hrWritePerMTok).toBe(10);
    expect(spec.maxOutput).toBe(128_000);
    expect(spec.contextWindow).toBe(1_000_000);
  });
});

describe('opus-4.8 — effort surface unchanged at the API level', () => {
  it('EFFORT_LEVELS is the canonical set: the SDK five, then ultra and persistent (only a model whose catalog menu lists them runs them)', () => {
    expect([...EFFORT_LEVELS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  });
});
