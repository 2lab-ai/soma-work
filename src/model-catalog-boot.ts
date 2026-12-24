/**
 * Boot step for the llmux model-catalog overlay (`llmux-boot.ts`): wire the
 * fetcher, then fetch once so catalog models are selectable from the first
 * turn. The fetcher resolves the baseUrl from the live settings on every call,
 * so TTL background refreshes (`maybeRefreshInBackground`) follow an admin's
 * change and fill the catalog once an llmux that was down answers again.
 * Fail-soft: errors never block boot.
 */

import { fetchLlmuxModels } from './auth/llmux-client';
import { Logger } from './logger';
import { type CatalogFetcher, modelCatalog } from './model-catalog';

const logger = new Logger('ModelCatalogBoot');

export interface BootModelCatalogResult {
  ok: boolean;
  /** Entry count after the step (current entries on failure). */
  count: number;
  error?: string;
}

/** Wire the llmux catalog fetcher and fetch the catalog once. Never throws. */
export async function bootModelCatalog(fetchImpl?: CatalogFetcher): Promise<BootModelCatalogResult> {
  modelCatalog.setFetcher(fetchImpl ?? (() => fetchLlmuxModels()));

  const result = await modelCatalog.refresh();
  if (result.ok) {
    logger.info(`llmux model catalog: ${result.count} models`);
  } else {
    const fetchedAt = modelCatalog.getFetchedAt();
    const snapshotAge = fetchedAt ? `snapshot age ${Math.round((Date.now() - fetchedAt) / 60_000)}min` : 'no snapshot';
    logger.warn(
      `llmux model catalog fetch failed — using static allow-list (+${result.count} snapshot models, ${snapshotAge}): ${result.error}`,
    );
  }
  return { ok: result.ok, count: result.count, error: result.error };
}
