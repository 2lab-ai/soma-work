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
    return readKey(file) ?? save(file, created);
  } catch (error) {
    logger.warn('The dashboard session key could not be kept: sign-ins will not survive a restart', error);
    return created;
  }
}

function readKey(file: string): string | undefined {
  try {
    const kept = fs.readFileSync(file, 'utf-8').trim();
    return KEY_RE.test(kept) ? kept : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The key that is kept: this one, or that of a process that started at the same time and saved its own first. That
 * process signs with it already, so what is at `file` is never deleted unseen.
 */
function save(file: string, created: string): string {
  const own = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const aside = `${own}.aside`;
  try {
    atomicWriteFile(own, `${created}\n`);
    // Again after a damaged file was moved away, by this process or by the other one.
    for (let look = 0; look < 5; look++) {
      if (link(own, file)) return created;
      const first = readKey(file);
      if (first) return first;
      // Not a key when it was read. By now it may be one: look at what was moved, and put a key back.
      if (!move(file, aside)) continue;
      if (readKey(aside)) link(aside, file);
      fs.rmSync(aside, { force: true }); // not in `finally`: a key that could not be put back is only here
    }
    throw new Error('the key file is damaged and could not be replaced');
  } finally {
    fs.rmSync(own, { force: true });
  }
}

/** False when there is nothing at `from`: the other process moved it first. */
function move(from: string, to: string): boolean {
  try {
    fs.renameSync(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Unlike a rename, a link does not replace a file that is there: false then. */
function link(from: string, to: string): boolean {
  try {
    fs.linkSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  fsyncDir(path.dirname(to));
  return true;
}
