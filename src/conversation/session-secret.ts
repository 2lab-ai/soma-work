/**
 * The key that signs dashboard sign-ins when the operator set none (`DASHBOARD_JWT_SECRET`, `CONVERSATION_VIEWER_TOKEN`).
 *
 * Made once and kept in the secret store, which no model reads. The leading dot keeps it out of what an admin manages
 * there: a `{"$secret": …}` reference and the 비밀 tab take no such name (`isSecretName`).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFile } from '@soma/common/atomic-write';
import { SECRETS_DIR } from '../env-paths';
import { Logger } from '../logger';

const logger = new Logger('DashboardSessionKey');

const KEY_RE = /^[0-9a-f]{64}$/;

let key: string | undefined;

export function generatedSessionSecret(): string {
  key ??= loadOrCreate();
  return key;
}

function loadOrCreate(): string {
  const created = crypto.randomBytes(32).toString('hex');
  try {
    const file = path.join(SECRETS_DIR, '.dashboard-session-key');
    const kept = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim() : '';
    if (KEY_RE.test(kept)) return kept;
    atomicWriteFile(file, `${created}\n`);
  } catch (error) {
    logger.warn('The dashboard session key could not be kept: sign-ins will not survive a restart', error);
  }
  return created;
}
