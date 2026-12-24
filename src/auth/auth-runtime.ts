import * as path from 'node:path';
import { createLlmuxSettings, type LlmuxSettings } from '@soma/llmux/settings';
import { config } from '../config';
import { Logger } from '../logger';

/**
 * This bot's llmux connection: where llmux is and the client key it is called with (`@soma/llmux/settings`).
 *
 * `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` in the environment are the defaults at boot; an admin changes the live
 * values on the `auth` card, kept in `DATA_DIR/auth-runtime.json`, which wins over the environment. An older build also
 * kept a `mode` there — it is not read.
 */
let _overridePath: string | null = null;

const store = createLlmuxSettings({
  file: () => _overridePath ?? path.join(process.env.DATA_DIR || './data', 'auth-runtime.json'),
  defaults: () => config.auth.llmux,
  logger: new Logger('AuthRuntime'),
});

export type { LlmuxSettings };

/** Live llmux settings (defensive copy). */
export function getLlmuxSettings(): LlmuxSettings {
  return store.settings();
}

/**
 * Credential for llmux's admin API at `targetBaseUrl` (default: the live address). Never this host's own admin key for
 * another host's address.
 */
export function getLlmuxAdminKey(targetBaseUrl?: string): string {
  return store.adminKey(targetBaseUrl);
}

/** Update the live settings; an omitted or blank field keeps its value. Throws, changing nothing, when not saved. */
export function setLlmuxSettings(update: { baseUrl?: string; apiKey?: string }): LlmuxSettings {
  return store.update(update);
}

/** Test-only: reset the live state (and optionally point the store elsewhere). */
export function resetAuthRuntimeForTests(overridePath?: string): void {
  _overridePath = overridePath ?? null;
  store.reset();
}
