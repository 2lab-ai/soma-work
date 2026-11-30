/**
 * Git credentials for a node turn (#1531, .prd/42 §4 · §6, D2 · R8): the main end of the git credential helper the
 * node's CLI env names (`rpc` call `git-credential` on the turn's data connection).
 *
 * A token is issued only:
 *   - while its turn lives (its turn token is live — `isTurnLive`), checked again after GitHub answered;
 *   - for the session's repository, which the main side knows (the placement's `repo`), over https to github.com — a
 *     request naming another repository, host or protocol is refused;
 *   - as a GitHub App installation token narrowed to that one repository with `contents` and `pull_requests` only
 *     ({@link GIT_TOKEN_PERMISSIONS}; GitHub adds read-only `metadata` to every token).
 *
 * Every token is written to the ledger (`DATA_DIR/remote-node-git-tokens.json`, atomic, `.bak`, 0600 — the model's
 * file tools may not touch it: `approvalRecordPaths`) before it is handed out: a hash id, node, session, turn, repo,
 * issued and expiry times, state. Its value stays only while it is live — the revoke call needs it — and goes when it
 * is revoked or expired. When the turn ends or its node is deleted, its tokens are revoked through GitHub
 * (`DELETE /installation/token`), so they answer 401 at once rather than living out their hour; at a start every token
 * still live is revoked (no turn outlives the main side). A revoke GitHub refuses is `revoke_failed` and tried again at
 * the next sweep until the token expires.
 *
 * What the node does with a token it was given cannot be taken back before the revoke — the owner of the node can read
 * the helper's output (D2's cost, ADR 0004).
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { Logger } from '../logger';
import type { TurnBinding } from './turn-tokens';

export const GIT_TOKEN_LEDGER_FILE = 'remote-node-git-tokens.json';
/** What a node turn's git token may do: the repository's contents and its pull requests. Nothing else. */
export const GIT_TOKEN_PERMISSIONS = Object.freeze({ contents: 'write', pull_requests: 'write' } as const);
export type GitTokenPermissions = typeof GIT_TOKEN_PERMISSIONS;

const GITHUB_HOST = 'github.com';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const logger = new Logger('RemoteNodeGitCredentials');
const warn = (message: string, detail?: unknown) => logger.warn(message, detail);

export interface GitRepository {
  readonly owner: string;
  readonly name: string;
}

/** GitHub, as the git credentials use it (the App's installation tokens). */
export interface GitTokenAuthority {
  /** A new installation token for exactly `repo`, with exactly `permissions`. */
  mint(repo: GitRepository, permissions: GitTokenPermissions): Promise<{ token: string; expiresAt: number }>;
  /** Revoke `token` now (`DELETE /installation/token`, authenticated by the token itself). */
  revoke(token: string): Promise<void>;
}

export class GitCredentialRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitCredentialRefusedError';
  }
}

export type GitTokenState = 'live' | 'revoked' | 'expired' | 'revoke_failed';

export interface GitTokenEntry {
  /** The first 16 hex digits of the token's SHA-256 — the only name it has in a log. */
  readonly id: string;
  readonly nodeId: string;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly repo: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly state: GitTokenState;
  readonly revokedAt?: number;
}

interface StoredEntry extends GitTokenEntry {
  /** The value, kept while it can still be used (live, revoke_failed) — the revoke call needs it. */
  readonly secret?: string;
}

interface LedgerFile {
  version: 1;
  entries: StoredEntry[];
}

/** A turn's binding and the session repository its placement names. */
export interface GitTurn extends TurnBinding {
  readonly repo?: string;
}

export interface GitCredentialRequest {
  readonly protocol?: string;
  readonly host?: string;
  readonly path?: string;
}

export interface GitCredentialAnswer {
  readonly username: 'x-access-token';
  readonly password: string;
  readonly expiresAt: number;
}

function parseEntry(raw: unknown): StoredEntry {
  const r = raw as Record<string, unknown>;
  const str = (key: string) => {
    if (typeof r?.[key] !== 'string') throw new Error(`a git token entry has no ${key}`);
    return r[key] as string;
  };
  const num = (key: string) => {
    if (typeof r?.[key] !== 'number' || !Number.isFinite(r[key])) throw new Error(`a git token entry has no ${key}`);
    return r[key] as number;
  };
  const state = r.state;
  if (state !== 'live' && state !== 'revoked' && state !== 'expired' && state !== 'revoke_failed') {
    throw new Error('a git token entry has an unknown state');
  }
  if (r.secret !== undefined && typeof r.secret !== 'string') throw new Error('a git token entry has a bad secret');
  return {
    id: str('id'),
    nodeId: str('nodeId'),
    sessionKey: str('sessionKey'),
    turnId: str('turnId'),
    repo: str('repo'),
    issuedAt: num('issuedAt'),
    expiresAt: num('expiresAt'),
    state,
    ...(r.revokedAt !== undefined ? { revokedAt: num('revokedAt') } : {}),
    ...(typeof r.secret === 'string' ? { secret: r.secret } : {}),
  };
}

function parseLedger(raw: unknown): LedgerFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
  const { version, entries } = raw as { version?: unknown; entries?: unknown };
  if (version !== 1) throw new Error(`unknown version ${String(version)}`);
  if (!Array.isArray(entries)) throw new Error('entries is not a list');
  return { version: 1, entries: entries.map(parseEntry) };
}

function withoutSecret(entry: StoredEntry): GitTokenEntry {
  const { secret: _secret, ...rest } = entry;
  return rest;
}

/** `owner/name` from git's `path` (`owner/name.git`, a leading or trailing slash), lowercased; undefined if not one. */
function repositoryOfPath(gitPath: string): string | undefined {
  const trimmed = gitPath
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  return REPO.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export interface GitCredentialsOptions {
  readonly dataDir: string;
  readonly authority: GitTokenAuthority;
  /** Whether the turn still runs (its turn token is live). */
  readonly isTurnLive: (binding: TurnBinding) => boolean;
  readonly now?: () => number;
}

export class GitCredentials {
  private readonly file: string;
  private readonly authority: GitTokenAuthority;
  private readonly isTurnLive: (binding: TurnBinding) => boolean;
  private readonly now: () => number;

  constructor(options: GitCredentialsOptions) {
    this.file = path.join(options.dataDir, GIT_TOKEN_LEDGER_FILE);
    this.authority = options.authority;
    this.isTurnLive = options.isTurnLive;
    this.now = options.now ?? Date.now;
  }

  /** A token for the session repository of `turn`, or {@link GitCredentialRefusedError}. */
  async issue(turn: GitTurn, request: GitCredentialRequest): Promise<GitCredentialAnswer> {
    const repo = turn.repo && REPO.test(turn.repo) ? turn.repo : undefined;
    if (!repo) throw new GitCredentialRefusedError('this session has no repository the main host knows');
    if ((request.protocol ?? '').toLowerCase() !== 'https') {
      throw new GitCredentialRefusedError('only https is served');
    }
    if ((request.host ?? '').toLowerCase() !== GITHUB_HOST) {
      throw new GitCredentialRefusedError(`only ${GITHUB_HOST} is served`);
    }
    if (request.path !== undefined && repositoryOfPath(request.path) !== repo.toLowerCase()) {
      throw new GitCredentialRefusedError(`only the session repository ${repo} is served`);
    }
    if (!this.isTurnLive(turn)) throw new GitCredentialRefusedError('the turn is not running');
    const [owner, name] = repo.split('/');
    const minted = await this.authority.mint({ owner, name }, GIT_TOKEN_PERMISSIONS);
    const entry: StoredEntry = {
      id: createHash('sha256').update(minted.token).digest('hex').slice(0, 16),
      nodeId: turn.nodeId,
      sessionKey: turn.sessionKey,
      turnId: turn.turnId,
      repo,
      issuedAt: this.now(),
      expiresAt: minted.expiresAt,
      state: 'live',
      secret: minted.token,
    };
    // In the ledger before it leaves: a token no record knows of could not be revoked.
    const ledger = this.load();
    ledger.entries.push(entry);
    this.save(ledger);
    if (!this.isTurnLive(turn)) {
      // The turn ended (or its node was deleted) while GitHub answered: the token never leaves.
      await this.revokeWhere((e) => e.id === entry.id);
      throw new GitCredentialRefusedError('the turn ended');
    }
    logger.info('Git token issued to a node turn', { id: entry.id, nodeId: turn.nodeId, repo });
    return { username: 'x-access-token', password: minted.token, expiresAt: minted.expiresAt };
  }

  /** The turn ended: revoke its tokens. How many GitHub revoked. */
  revokeTurn(binding: TurnBinding): Promise<number> {
    return this.revokeWhere(
      (e) => e.nodeId === binding.nodeId && e.sessionKey === binding.sessionKey && e.turnId === binding.turnId,
    );
  }

  /** The node was deleted: revoke every token of it. How many GitHub revoked. */
  revokeNode(nodeId: string): Promise<number> {
    return this.revokeWhere((e) => e.nodeId === nodeId);
  }

  /** At a start (no turn survived the restart): revoke every token still usable. How many GitHub revoked. */
  revokeLiveAtStartup(): Promise<number> {
    return this.revokeWhere(() => true);
  }

  /** The ledger as it is, without any token value. Throws when it cannot be read. */
  entries(): GitTokenEntry[] {
    return this.load().entries.map(withoutSecret);
  }

  /** Revoke the usable tokens `match` picks; an expired one is marked expired (its value dropped) without a call. */
  private async revokeWhere(match: (entry: StoredEntry) => boolean): Promise<number> {
    const candidates = this.load().entries.filter(
      (e) => (e.state === 'live' || e.state === 'revoke_failed') && match(e),
    );
    let revoked = 0;
    for (const candidate of candidates) {
      if (candidate.expiresAt <= this.now() || !candidate.secret) {
        this.update(candidate.id, { state: 'expired' });
        continue;
      }
      try {
        await this.authority.revoke(candidate.secret);
        this.update(candidate.id, { state: 'revoked', revokedAt: this.now() });
        revoked += 1;
        logger.info('Git token of a node turn revoked', { id: candidate.id, nodeId: candidate.nodeId });
      } catch (error) {
        this.update(candidate.id, { state: 'revoke_failed' });
        logger.warn('GitHub did not revoke a node turn’s git token; tried again at the next sweep', {
          id: candidate.id,
          error: (error as Error)?.message,
        });
      }
    }
    return revoked;
  }

  private update(id: string, change: { state: GitTokenState; revokedAt?: number }): void {
    const ledger = this.load();
    const index = ledger.entries.findIndex((e) => e.id === id);
    if (index < 0) return;
    const { secret, ...rest } = ledger.entries[index];
    // A failed revoke keeps the value (it is needed to try again); every other end drops it.
    ledger.entries[index] = {
      ...rest,
      ...change,
      ...(change.state === 'revoke_failed' && secret ? { secret } : {}),
    };
    this.save(ledger);
  }

  private load(): LedgerFile {
    return readJsonWithBackup(this.file, parseLedger, { warn }) ?? { version: 1, entries: [] };
  }

  private save(ledger: LedgerFile): void {
    atomicWriteJson(this.file, ledger, {
      warn,
      validatePrevious: (raw) => {
        parseLedger(raw);
        return true;
      },
    });
  }
}

/** The authority of the main host's GitHub App (`config.github`): built on first use; none when no App is set up. */
export function githubAppTokenAuthority(): GitTokenAuthority {
  const app = async () => {
    const { getGitHubAppAuth } = await import('../github-auth');
    const auth = getGitHubAppAuth();
    if (!auth) throw new GitCredentialRefusedError('this main host has no GitHub App');
    return auth;
  };
  return {
    mint: async (repo, permissions) => (await app()).mintRepositoryToken(repo.owner, repo.name, permissions),
    revoke: async (token) => (await app()).revokeInstallationToken(token),
  };
}
