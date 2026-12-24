/** One bot's llmux connection for the tests: the real settings and tenant keys on files the test names. */
import { createLlmuxSettings } from '../settings';
import { createTenantKeys } from '../tenant-keys';

/** Silent; a test that needs to see a line spies on it. */
export const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

export const DEFAULTS = { baseUrl: 'http://localhost:3456', apiKey: 'llmux-local' };

let _settingsFile = '';
let _keysFile = '';

export const settings = createLlmuxSettings({ file: () => _settingsFile, defaults: () => DEFAULTS, logger: log });
const { reset, ...tenantKeys } = createTenantKeys({ connection: settings, file: () => _keysFile, logger: log });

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
