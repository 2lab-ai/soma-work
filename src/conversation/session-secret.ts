/**
 * The key that signs dashboard sign-ins when the operator set none (`DASHBOARD_JWT_SECRET`, `CONVERSATION_VIEWER_TOKEN`).
 *
 * Made once and kept in the secret store, which no model reads. The leading dot keeps it out of what an admin manages
 * there: a `{"$secret": …}` reference and the 비밀 tab take no such name (`isSecretName`).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFile, fsyncDir } from '@soma/common/atomic-write';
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
    fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
    // The operator may keep the store behind a link, which `atomicWriteFile` does not follow.
    const file = path.join(fs.realpathSync(SECRETS_DIR), '.dashboard-session-key');
    const kept = readKey(file);
    if (kept) return kept;
    fs.rmSync(file, { force: true });
    return saveFirst(file, created);
  } catch (error) {
    logger.warn('The dashboard session key could not be kept: sign-ins will not survive a restart', error);
    return created;
  }
}

function readKey(file: string): string | undefined {
  const kept = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim() : '';
  return KEY_RE.test(kept) ? kept : undefined;
}

/** The key that is kept: this one, or that of a process that started at the same time and saved its own first. */
function saveFirst(file: string, created: string): string {
  const own = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  atomicWriteFile(own, `${created}\n`);
  try {
    // Unlike a rename, a link does not replace a file that is there.
    fs.linkSync(own, file);
    fsyncDir(path.dirname(file));
  } catch (error) {
    const first = readKey(file);
    if (!first) throw error;
    return first;
  } finally {
    fs.rmSync(own, { force: true });
  }
  return created;
}
