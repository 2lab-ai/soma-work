/**
 * The boot steps that need llmux (`src/index.ts`, before Slack starts). Never throws: with llmux down the bot still
 * starts and connects to Slack, the log says so once with the address, and each turn answers for itself
 * (`assertLlmuxAnswers`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { plainAddress } from '@soma/llmux/loopback';
import { isLoopbackBaseUrl, isRealKey } from '@soma/llmux/settings';
import { getLlmuxSettings } from './auth/auth-runtime';
import { assertLlmuxAnswers } from './auth/llmux-reachable';
import { rotateLlmuxTenantKeysOnce } from './deploy/rotate-llmux-tenant-keys-once';
import { Logger } from './logger';
import { bootModelCatalog } from './model-catalog-boot';
import { userSettingsStore } from './user-settings-store';

const logger = new Logger('LlmuxBoot');

/**
 * 2026-12-03 one-time pass: rotate every person's llmux key once, now that `key` hands keys out only to people an admin
 * turned on. The copies people took home die; the new secrets are stored for their soma-work work (per-person metering
 * continues) and sent to nobody. Before Slack starts, so no turn runs on an old secret. llmux trouble leaves the marker
 * unwritten (or partial) and the next boot retries.
 */
async function rotateTenantKeysOnce(dataDir: string): Promise<void> {
  try {
    const rotation = await rotateLlmuxTenantKeysOnce({
      dataDir,
      profileOf: (userId) => {
        const settings = userSettingsStore.getUserSettings(userId);
        return { name: settings?.slackName, email: settings?.email };
      },
      // A key llmux refused stays a pending revocation on the Claude Code 키 tab (다시 교체), for someone switched off;
      // a rotated or revoked key leaves nothing pending.
      onResult: (userId, result) => {
        if (result !== 'failed') userSettingsStore.setLlmuxKeyRevokePending(userId, false);
        else if (!userSettingsStore.getLlmuxKeyAccess(userId)) userSettingsStore.setLlmuxKeyRevokePending(userId, true);
      },
    });
    const summary = `llmux tenant key one-time rotation: ${rotation.outcome} (rotated ${rotation.rotated.length}, revoked ${rotation.revoked.length}, failed ${rotation.failed.length}${rotation.failed.length ? ` [${rotation.failed.join(', ')}]` : ''}, untouched llmux keys ${rotation.untouched.length}${rotation.untouched.length ? ` [${rotation.untouched.map((k) => `${k.id} ${k.name}`).join('; ')}]` : ''}${rotation.reason ? `, reason=${rotation.reason}` : ''}, marker=${rotation.markerFile})`;
    const finished = rotation.outcome === 'done' || rotation.outcome === 'marker-present';
    if (finished) logger.info(summary);
    else logger.warn(summary);
  } catch (error) {
    logger.warn(
      `llmux tenant key one-time rotation: failed (non-fatal, retried next boot): ${(error as Error).message}`,
    );
  }
}

export async function bootLlmux(params: { dataDir: string }): Promise<{ answers: boolean }> {
  let answers = true;
  try {
    await assertLlmuxAnswers({ graceMs: 0 });
  } catch (error) {
    answers = false;
    logger.warn(
      `llmux does not answer at ${plainAddress(getLlmuxSettings().baseUrl)} — the bot starts, but every turn fails until it does: ${(error as Error).message}`,
    );
  }
  if (answers) await rotateTenantKeysOnce(params.dataDir);
  if (process.env.AUTH_MODE?.trim().toLowerCase() === 'ccp') {
    logger.warn('AUTH_MODE=ccp is no longer read: every model call goes through llmux. Remove the line');
  }
  const { baseUrl, apiKey } = getLlmuxSettings();
  if (!isLoopbackBaseUrl(baseUrl) && !isRealKey(apiKey)) {
    logger.warn(
      `llmux at ${plainAddress(baseUrl)} is on another machine and no key is set (ANTHROPIC_API_KEY): it refuses every turn`,
    );
  }
  if (fs.existsSync(path.join(params.dataDir, 'cct-store.json'))) {
    logger.warn(
      'cct-store.json in the data directory is no longer read. It may still hold Claude logins of an older build: revoke them and delete the file when you do not need to go back',
    );
  }
  // With llmux down too: it wires the fetcher that fills the catalog once llmux is back, and reads the last snapshot.
  await bootModelCatalog();
  return { answers };
}
