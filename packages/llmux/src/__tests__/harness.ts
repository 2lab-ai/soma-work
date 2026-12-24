/** One bot's llmux connection for the tests: the real settings and tenant keys on files the test names. */
import { createLlmuxSettings } from '../settings';
import { createTenantKeys } from '../tenant-keys';

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

export const DEFAULTS = { baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' };

let _settingsFile = '';
let _keysFile = '';

export const settings = createLlmuxSettings({ file: () => _settingsFile, defaults: () => DEFAULTS, logger: silent });
const { reset, ...tenantKeys } = createTenantKeys({ connection: settings, file: () => _keysFile, logger: silent });

export const {
  checkTenantKey,
  describeHeldTenantKeyUsage,
  describeTenantKey,
  ensureTenantKey,
  listUnheldTenantKeys,
  planTenantKeyRotation,
  retireHeldTenantKey,
  rotateTenantKey,
  rotateUnheldTenantKey,
  storedTenantKey,
} = tenantKeys;

export const setLlmuxSettings = settings.update;

/** Point the settings at `file` and forget the live state (a restart). */
export function useSettingsFile(file: string): void {
  _settingsFile = file;
  settings.reset();
}

/** Point the tenant keys at `file` and forget the state in memory (a restart). */
export function useTenantKeysFile(file: string): void {
  _keysFile = file;
  reset();
}
