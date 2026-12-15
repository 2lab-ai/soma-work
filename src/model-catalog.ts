/**
 * llmux model-catalog overlay (`GET /llmux/models`).
 *
 * Runtime store that makes llmux-served model ids (e.g. `grok-4.5`)
 * selectable — with correct aliases, display names, effort menus, and
 * context windows — WITHOUT touching the static `AVAILABLE_MODELS`
 * allow-list in `user-settings-store.ts` (Issue #656 guard: that list never
 * shrinks; the catalog only ever EXTENDS selection).
 *
 * Layering (must stay acyclic):
 *   model-catalog  ←  user-settings-store   (selection overlay)
 *   model-catalog  ←  metrics/model-registry (context-window overlay)
 *   model-catalog  ←  build-stream-options   (SDK window workaround + effort clamp)
 *
 * This module therefore imports NEITHER user-settings-store NOR
 * model-registry. The llmux fetcher is injected (`setFetcher` at boot in
 * `src/index.ts`, llmux auth mode only) rather than imported, so importing
 * this module never drags in auth-runtime/config — and unit tests can never
 * hit the network or write a snapshot by accident (no fetcher wired ⇒
 * refresh is a no-op).
 *
 * Persistence: `${DATA_DIR}/model-catalog.json`, written atomically
 * (tmp → renameSync, previous file preserved as `.bak`) per rules/config.md.
 * The snapshot is loaded synchronously at module import so importers that
 * coerce persisted model ids at THEIR import time (user-settings-store's
 * constructor-time `loadSettings`) already see the last known catalog.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CatalogModel } from 'soma-lib';
import {
  clampEffortToSupported,
  isSdkEffortLevel,
  normalizeCatalogEntries,
  SDK_EFFORT_LEVELS,
  type SdkEffortLevel,
} from 'soma-lib';
import type { LlmuxModelEntry } from './auth/llmux-client';
import { DATA_DIR } from './env-paths';
import { Logger } from './logger';

const logger = new Logger('ModelCatalog');

// Normalized catalog entry (aliases/efforts lowercased, `max_context` →
// `maxContext`). The row shape is the SHARED soma-lib one — soma and soma-work
// must agree on what a `/llmux/models` row is once it crosses the wire, so a
// snapshot written by one is loadable by the other. Store policy stays here.
export type { CatalogModel } from 'soma-lib';

const SNAPSHOT_FILE_NAME = 'model-catalog.json';
/** Min gap between two llmux fetch attempts (success or failure). */
const REFRESH_COOLDOWN_MS = 60_000;
/**
 * Min gap between two FORCED fetch attempts. Forced refreshes (admin `model`,
 * unknown-model re-resolution) bypass the normal 60s cooldown but keep this
 * short throttle so repeated typo input / admin spam cannot hammer llmux.
 */
const FORCE_REFRESH_COOLDOWN_MS = 5_000;
/** Stale-while-revalidate TTL for `maybeRefreshInBackground`. */
const REFRESH_TTL_MS = 10 * 60_000;

export type CatalogFetcher = () => Promise<LlmuxModelEntry[]>;

export interface RefreshOptions {
  /**
   * Bypass the normal 60s attempt cooldown (still deduped against in-flight
   * fetches and throttled by {@link FORCE_REFRESH_COOLDOWN_MS} between two
   * forced attempts).
   */
  force?: boolean;
}

export interface RefreshResult {
  ok: boolean;
  /** Entry count after the refresh (current entries on failure/skip). */
  count: number;
  /** True when no fetch was attempted (cooldown, in-flight reuse never sets this, no fetcher). */
  skipped?: boolean;
  error?: string;
}

interface SnapshotShape {
  fetchedAt: number | null;
  models: CatalogRow[];
}

/**
 * A catalog row plus the input kinds llmux delivers to the model (`input_modalities` on the wire, `inputModalities` in
 * the snapshot). soma-lib's shared row does not carry it yet, so it is read here from the same raw rows. Absent = the
 * row's llmux predates the field: no audio.
 */
export type CatalogRow = CatalogModel & { inputModalities?: string[] };

function modalitiesOf(raw: unknown): string[] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const row = raw as { input_modalities?: unknown; inputModalities?: unknown };
  const value = row.input_modalities ?? row.inputModalities;
  if (!Array.isArray(value)) return undefined;
  return value.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase());
}

function normalizeEntries(raw: unknown[]): CatalogRow[] {
  // Shared defensive normalization (wire `max_context` and snapshot
  // `maxContext` both accepted, ids deduped case-insensitively first-wins).
  // No `fallbackGroup` — soma-work's convention is `''` for an undeclared group.
  // `input_modalities` comes from the raw row soma-lib kept: the first row that normalizes on its own to that id
  // (an earlier row it drops as invalid, or a later duplicate, never lends its capability).
  const winners = new Map<string, unknown>();
  for (const row of raw) {
    const id = normalizeCatalogEntries([row])[0]?.id.toLowerCase();
    if (id && !winners.has(id)) winners.set(id, row);
  }
  return normalizeCatalogEntries(raw).map((m) => {
    const inputModalities = modalitiesOf(winners.get(m.id.toLowerCase()));
    return inputModalities ? { ...m, inputModalities } : m;
  });
}

class ModelCatalog {
  private entries: CatalogRow[] = [];
  private byId = new Map<string, CatalogRow>();
  private byAlias = new Map<string, CatalogRow>();
  private fetchedAt: number | null = null;
  private lastAttemptAt = 0;
  private lastForcedAttemptAt = 0;
  private inFlight: Promise<RefreshResult> | null = null;
  private fetcher: CatalogFetcher | null = null;
  private snapshotPathOverride: string | null = null;

  private snapshotFile(): string {
    return this.snapshotPathOverride ?? path.join(DATA_DIR, SNAPSHOT_FILE_NAME);
  }

  private setEntries(entries: CatalogRow[]): void {
    this.entries = entries;
    this.byId = new Map(entries.map((m) => [m.id.toLowerCase(), m]));
    this.byAlias = new Map();
    for (const m of entries) {
      for (const alias of m.aliases) {
        if (!this.byAlias.has(alias)) this.byAlias.set(alias, m);
      }
    }
  }

  /**
   * Inject the llmux fetch implementation (boot-time, llmux auth mode only).
   * Without a fetcher every refresh is a safe no-op — the catalog then only
   * serves whatever the on-disk snapshot provided.
   */
  setFetcher(fetcher: CatalogFetcher | null): void {
    this.fetcher = fetcher;
  }

  // ---------------------------------------------------------------- accessors

  getModels(): CatalogRow[] {
    return [...this.entries];
  }

  getById(id: string): CatalogRow | null {
    if (typeof id !== 'string') return null;
    return this.byId.get(id.trim().toLowerCase()) ?? null;
  }

  /** Case-insensitive id match, then alias match → canonical id (or null). */
  resolveInput(input: string): string | null {
    if (typeof input !== 'string') return null;
    const normalized = input.trim().toLowerCase();
    if (normalized.length === 0) return null;
    const byId = this.byId.get(normalized);
    if (byId) return byId.id;
    const byAlias = this.byAlias.get(normalized);
    return byAlias ? byAlias.id : null;
  }

  getDisplayName(id: string): string | null {
    return this.getById(id)?.name ?? null;
  }

  getEffortsFor(id: string): string[] | null {
    const m = this.getById(id);
    return m ? [...m.efforts] : null;
  }

  getContextWindowFor(id: string): number | null {
    return this.getById(id)?.maxContext ?? null;
  }

  /**
   * Whether `model` (an id or an alias, `[1m]` rows included) takes audio input: its row lists `audio` in
   * `input_modalities` (llmux `.prd/29-audio-input.md` — GPT-6.3 Astra). Unknown model or an llmux without the field:
   * false, so the clip goes as a transcript rather than to a model that would refuse it.
   */
  takesAudio(model: string): boolean {
    const id = this.resolveInput(model);
    return !!id && (this.getById(id)?.inputModalities?.includes('audio') ?? false);
  }

  getGroupFor(id: string): string | null {
    const m = this.getById(id);
    return m && m.group.length > 0 ? m.group : null;
  }

  getFetchedAt(): number | null {
    return this.fetchedAt;
  }

  // ------------------------------------------------------------- persistence

  /**
   * Load the snapshot from disk. Parse failures WARN (never throw) and fall
   * back to `${file}.bak` per rules/config.md — a corrupt live file must not
   * silently zero the catalog.
   */
  loadSnapshotSync(): void {
    const file = this.snapshotFile();
    for (const candidate of [file, `${file}.bak`]) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as Partial<SnapshotShape>;
        if (!Array.isArray(parsed?.models)) {
          logger.warn(`model-catalog snapshot has no models array, ignoring: ${candidate}`);
          continue;
        }
        this.setEntries(normalizeEntries(parsed.models));
        this.fetchedAt = typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : null;
        logger.info(`Loaded model-catalog snapshot (${this.entries.length} models) from ${candidate}`);
        return;
      } catch (error) {
        logger.warn(`Failed to load model-catalog snapshot ${candidate}: ${(error as Error).message}`);
      }
    }
  }

  /** Atomic snapshot write: tmp → rename, previous file kept as `.bak`. Never throws. */
  private saveSnapshot(): void {
    const file = this.snapshotFile();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload: SnapshotShape = { fetchedAt: this.fetchedAt, models: this.entries };
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      if (fs.existsSync(file)) {
        fs.copyFileSync(file, `${file}.bak`);
      }
      fs.renameSync(tmp, file);
      logger.debug(`Saved model-catalog snapshot (${this.entries.length} models)`);
    } catch (error) {
      logger.warn(`Failed to save model-catalog snapshot: ${(error as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ refresh

  /**
   * Fetch the catalog from llmux. Success replaces entries + persists the
   * snapshot; failure WARNs and keeps the current entries (never downgrade).
   * In-flight calls are deduped; attempts are rate-limited by a 60s cooldown.
   *
   * `opts.force` (admin `model` refresh, unknown-model re-resolution) bypasses
   * the 60s cooldown; two forced attempts are still ≥ 5s apart
   * ({@link FORCE_REFRESH_COOLDOWN_MS}) so bad input cannot hammer llmux.
   */
  refresh(fetchImpl?: CatalogFetcher, opts?: RefreshOptions): Promise<RefreshResult> {
    if (this.inFlight) return this.inFlight;

    const fetcher = fetchImpl ?? this.fetcher;
    if (!fetcher) {
      return Promise.resolve({ ok: false, count: this.entries.length, skipped: true, error: 'no fetcher wired' });
    }
    const now = Date.now();
    if (opts?.force) {
      if (now - this.lastForcedAttemptAt < FORCE_REFRESH_COOLDOWN_MS) {
        return Promise.resolve({ ok: false, count: this.entries.length, skipped: true, error: 'force cooldown' });
      }
      this.lastForcedAttemptAt = now;
    } else if (now - this.lastAttemptAt < REFRESH_COOLDOWN_MS) {
      return Promise.resolve({ ok: false, count: this.entries.length, skipped: true, error: 'cooldown' });
    }
    this.lastAttemptAt = now;

    this.inFlight = (async (): Promise<RefreshResult> => {
      try {
        const models = await fetcher();
        this.setEntries(normalizeEntries(models));
        this.fetchedAt = Date.now();
        this.saveSnapshot();
        logger.info(`Refreshed llmux model catalog (${this.entries.length} models)`);
        return { ok: true, count: this.entries.length };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`llmux model catalog refresh failed (keeping ${this.entries.length} known models): ${message}`);
        return { ok: false, count: this.entries.length, error: message };
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  /**
   * Fire-and-forget refresh when the catalog is stale (> 10 min TTL).
   * All errors are swallowed — callers (e.g. `/z model` card render) must
   * never block or fail on catalog freshness.
   */
  maybeRefreshInBackground(fetchImpl?: CatalogFetcher): void {
    if (this.fetchedAt !== null && Date.now() - this.fetchedAt < REFRESH_TTL_MS) return;
    if (!fetchImpl && !this.fetcher) return;
    void this.refresh(fetchImpl).catch(() => {
      /* refresh never rejects, defensive */
    });
  }

  // --------------------------------------------------------------- test hooks

  /** TEST ONLY — reset all runtime state (entries, timestamps, fetcher). */
  __testReset(): void {
    this.setEntries([]);
    this.fetchedAt = null;
    this.lastAttemptAt = 0;
    this.lastForcedAttemptAt = 0;
    this.inFlight = null;
    this.fetcher = null;
  }

  /**
   * TEST ONLY — seed entries directly (raw llmux wire shape). Marks the
   * catalog fresh (`fetchedAt = now`) so background refresh stays quiet.
   */
  __testSeed(entries: Array<Partial<LlmuxModelEntry>>): void {
    this.setEntries(normalizeEntries(entries));
    this.fetchedAt = Date.now();
  }

  /** TEST ONLY — redirect the snapshot file (null restores the DATA_DIR default). */
  setSnapshotPathForTests(filePath: string | null): void {
    this.snapshotPathOverride = filePath;
  }
}

export const modelCatalog = new ModelCatalog();
// Load the last-known catalog BEFORE any importer runs its own import-time
// model coercion (user-settings-store's constructor loads user settings at
// module import; without this, persisted catalog models would be coerced to
// DEFAULT_MODEL on every restart that beats the first llmux fetch).
modelCatalog.loadSnapshotSync();

/**
 * Clamp `effort` to what the catalog says `modelId` supports.
 *
 * - Model unknown to the catalog, or catalog efforts empty → `effort` as-is.
 * - `effort` included in the model's menu → unchanged.
 * - Otherwise → the highest supported effort that is ≤ the requested one on
 *   soma-lib's `EFFORT_LEVELS` order (a superset of the store's levels —
 *   `ultra` exists upstream on some codex tiers); if nothing lower exists, the lowest
 *   supported effort. (grok: xhigh→high, max→high, low→low.)
 *
 * A model without a catalog menu runs the SDK levels: `ultra` — which only a
 * model whose menu lists it runs — lands as `max` there, the other levels pass
 * unchanged.
 *
 * Pure read over catalog state — never mutates session/user settings.
 * Clamp rule lives in soma-lib `clampEffortToSupported`; this wrapper only
 * supplies the catalog lookup.
 */
export function clampEffortToModel(modelId: string, effort: string): string {
  if (typeof effort !== 'string' || !effort) return effort;
  const menu = modelCatalog.getEffortsFor(modelId);
  return clampEffortToSupported(menu && menu.length > 0 ? menu : SDK_EFFORT_LEVELS, effort);
}

/**
 * The SDK / CLI `--effort` value `modelId` runs for `effort`: the catalog clamp, and `ultra` or `persistent` (kept only
 * on the codex tiers whose menu lists them — never SDK values) as the strongest SDK level the model takes. For a
 * one-shot call on a model other than the session's (the goal evaluator's override tier).
 */
export function sdkEffortForModel(modelId: string, effort: string): SdkEffortLevel {
  const clamped = clampEffortToModel(modelId, effort);
  if (isSdkEffortLevel(clamped)) return clamped;
  const strongest = clampEffortToModel(modelId, 'max');
  return isSdkEffortLevel(strongest) ? strongest : 'max';
}
