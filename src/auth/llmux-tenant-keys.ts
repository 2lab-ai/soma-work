/** The per-person llmux keys of this bot: `@soma/llmux/tenant-keys` on the live settings, kept under `DATA_DIR`. */
import * as path from 'node:path';
import { createTenantKeys } from '@soma/llmux/tenant-keys';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { getLlmuxAdminKey, getLlmuxSettings } from './auth-runtime';

export type {
  HeldTenantKeyUsage,
  RetireHeldTenantKeyResult,
  RotateTenantKeyResult,
  RotateUnheldTenantKeyResult,
  TenantKeyDescription,
  TenantKeyHealth,
  TenantKeyLease,
  TenantKeyRotationPlan,
  UnheldTenantKey,
} from '@soma/llmux/tenant-keys';

let _overridePath: string | null = null;

const { reset, ...keys } = createTenantKeys({
  connection: { settings: () => getLlmuxSettings(), adminKey: (targetBaseUrl) => getLlmuxAdminKey(targetBaseUrl) },
  file: () => _overridePath ?? path.join(DATA_DIR, 'llmux-tenant-keys.json'),
  logger: new Logger('LlmuxTenantKeys'),
});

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
} = keys;

/** Test-only: reset the state (and optionally point the store elsewhere). */
export function resetLlmuxTenantKeysForTests(overridePath?: string): void {
  _overridePath = overridePath ?? null;
  reset();
}
