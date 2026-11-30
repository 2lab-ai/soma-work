/**
 * Registration tokens (#1529, .prd/42 §6): what `agent install` hands a Slack user, and what
 * `POST /api/agent/register` takes in exchange for a node id. A token is bound to the user who asked (the node it
 * registers is theirs, whoever runs the install line), good for one hour and one registration.
 *
 * `DATA_DIR/remote-node-tokens.json`, written atomically with a `.bak` (rules/config.md); it holds a SHA-256 of each
 * token, never the token. Using one is a single synchronous read-check-write, so two registrations racing with the
 * same token cannot both win: the daemon runs one event loop, and nothing yields between the check and the write.
 * A file that cannot be read (and no usable `.bak`) throws — it is never taken for "no tokens".
 *
 * A user gets {@link REGISTRATION_TOKENS_PER_HOUR} an hour; the count is in the file, so a restart does not reset it.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { Logger } from '../logger';

export const REGISTRATION_TOKENS_FILE = 'remote-node-tokens.json';
export const REGISTRATION_TOKEN_PREFIX = 'swreg_';
export const REGISTRATION_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REGISTRATION_TOKENS_PER_HOUR = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;
/** How long a token's entry stays after it was issued: so a late use is told "expired" or "used", not "unknown". */
const RETAIN_MS = 24 * 60 * 60 * 1000;
/** Longer than any token this store makes; anything longer is not looked up. */
const MAX_TOKEN_LENGTH = 256;

const logger = new Logger('RegistrationTokens');
const warn = (message: string, detail?: unknown) => logger.warn(message, detail);

interface TokenEntry {
  /** SHA-256 (hex) of the token. */
  hash: string;
  owner: string;
  issuedAt: number;
  expiresAt: number;
  usedAt?: number;
}

interface TokenFile {
  version: 1;
  tokens: TokenEntry[];
}

export type IssueResult =
  | { readonly ok: true; readonly token: string; readonly expiresAt: number }
  | { readonly ok: false; readonly reason: 'rate-limited'; readonly retryAfterMs: number };

export type ConsumeResult =
  | { readonly ok: true; readonly owner: string }
  | { readonly ok: false; readonly reason: 'unknown' | 'used' | 'expired' };

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function parseFile(raw: unknown): TokenFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const { version, tokens } = raw as { version?: unknown; tokens?: unknown };
  if (version !== 1) throw new Error(`unknown version ${String(version)}`);
  if (!Array.isArray(tokens)) throw new Error('tokens is not a list');
  return {
    version: 1,
    tokens: tokens.map((entry) => {
      const e = entry as Partial<TokenEntry>;
      if (
        typeof e?.hash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(e.hash) ||
        typeof e.owner !== 'string' ||
        typeof e.issuedAt !== 'number' ||
        typeof e.expiresAt !== 'number' ||
        (e.usedAt !== undefined && typeof e.usedAt !== 'number')
      ) {
        throw new Error('a token entry is malformed');
      }
      return {
        hash: e.hash,
        owner: e.owner,
        issuedAt: e.issuedAt,
        expiresAt: e.expiresAt,
        ...(e.usedAt !== undefined ? { usedAt: e.usedAt } : {}),
      };
    }),
  };
}

export class RegistrationTokens {
  private readonly file: string;
  private readonly now: () => number;

  constructor(options: { readonly dataDir: string; readonly now?: () => number }) {
    this.file = path.join(options.dataDir, REGISTRATION_TOKENS_FILE);
    this.now = options.now ?? Date.now;
  }

  /** A new token for `owner`, or the rate limit. */
  issue(owner: string): IssueResult {
    const now = this.now();
    const state = this.load(now);
    const recent = state.tokens.filter((t) => t.owner === owner && t.issuedAt > now - RATE_WINDOW_MS);
    if (recent.length >= REGISTRATION_TOKENS_PER_HOUR) {
      const oldest = Math.min(...recent.map((t) => t.issuedAt));
      return { ok: false, reason: 'rate-limited', retryAfterMs: Math.max(1, oldest + RATE_WINDOW_MS - now) };
    }
    const token = `${REGISTRATION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const expiresAt = now + REGISTRATION_TOKEN_TTL_MS;
    state.tokens.push({ hash: hashOf(token), owner, issuedAt: now, expiresAt });
    this.save(state);
    return { ok: true, token, expiresAt };
  }

  /** Spend `token`: its owner, once, before it expires. */
  consume(token: unknown): ConsumeResult {
    if (typeof token !== 'string' || !token.startsWith(REGISTRATION_TOKEN_PREFIX) || token.length > MAX_TOKEN_LENGTH) {
      return { ok: false, reason: 'unknown' };
    }
    const now = this.now();
    const state = this.load(now);
    const hash = hashOf(token);
    const entry = state.tokens.find((t) => t.hash === hash);
    if (!entry) return { ok: false, reason: 'unknown' };
    if (entry.usedAt !== undefined) return { ok: false, reason: 'used' };
    if (now >= entry.expiresAt) return { ok: false, reason: 'expired' };
    entry.usedAt = now;
    // One write spends it (throws when that fails: the token stays good).
    this.save(state);
    // No `.bak` older than the use may stay — a damaged live file must not make a spent token good again: write again
    // (both copies hold the use), or remove the old `.bak` when that fails; when neither works, throw — the token is
    // spent in the live file, but that is not safe.
    try {
      this.save(state);
    } catch (error) {
      logger.warn('The token is spent, but its .bak could not be refreshed; removing the old .bak', {
        error: (error as Error)?.message,
      });
      fs.rmSync(`${this.file}.bak`, { force: true });
    }
    return { ok: true, owner: entry.owner };
  }

  /** The file, without the entries issued more than {@link RETAIN_MS} ago (long expired, outside the rate window). */
  private load(now: number): TokenFile {
    const state = readJsonWithBackup(this.file, parseFile, { warn }) ?? { version: 1, tokens: [] };
    return { version: 1, tokens: state.tokens.filter((t) => t.issuedAt > now - RETAIN_MS) };
  }

  private save(state: TokenFile): void {
    atomicWriteJson(this.file, state, {
      warn,
      validatePrevious: (raw) => {
        parseFile(raw);
        return true;
      },
    });
  }
}
