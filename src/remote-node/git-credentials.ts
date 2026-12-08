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
 * Every token is written to the ledger (`DATA_DIR/remote-node-git-tokens.json`, atomic, 0600 — the model's file tools
 * may not touch it: `approvalRecordPaths`) before it is handed out, in both copies: the write is made twice, so the
 * `.bak` knows it too; a token the ledger cannot keep in both is revoked at once and never leaves. The ledger never
 * loses the ability to revoke a token it handed out: the `.bak` is never removed (the last good copy), and a usable
 * entry without its value makes that copy damaged (the other is read; neither readable is an explicit error). An entry: a hash id, node, session, turn,
 * repo, issued and expiry times, state. Its value stays only while it can still be used — the revoke call needs it —
 * and goes when it is revoked or expired. When the turn ends or its node is deleted, its tokens are revoked through
 * GitHub (`DELETE /installation/token`), so they answer 401 at once rather than living out their hour; at the daemon's
 * start every token issued before it is revoked, whatever the registration switch says (`remote-node-git-sweep.ts` —
 * no turn outlives the main side). A revoke GitHub refuses is `revoke_pending` and tried again on a timer, backing off
 * to a bound ({@link DEFAULT_REVOKE_RETRY}), until GitHub revokes it or it expires. Revocations of one ledger run one
 * at a time in this process, so two never pick the same token.
 *
 * A turn's tokens are reused and capped (#1550): while a token of the turn for its repository has more than
 * {@link GIT_TOKEN_REUSE_MARGIN_MS} left, the helper's next request gets the same one (a `git push` asks several
 * times), one turn's requests are served one at a time (concurrent ones get the one token), and a turn is given at most
 * {@link MAX_GIT_TOKENS_PER_TURN} over its life. Ended entries (`revoked`, `expired`) older than
 * {@link GIT_TOKEN_LEDGER_RETENTION_MS} are dropped when the ledger is written; a usable one never is.
 *
 * What the node does with a token it was given cannot be taken back before the revoke — the owner of the node can read
 * the helper's output (D2's cost, ADR 0004).
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { atomicWriteJson, readJsonWithBackup } from '@soma/common/atomic-json';
import { Logger } from '../logger';
import { NODE_GIT_TOKEN_LEDGER_FILE } from '../remote-node-git-sweep';
import type { TurnBinding } from './turn-tokens';

export const GIT_TOKEN_LEDGER_FILE = NODE_GIT_TOKEN_LEDGER_FILE;
/** How a revoke GitHub refused is tried again: first after `firstMs`, then twice as long each time, never past `maxMs`. */
export const DEFAULT_REVOKE_RETRY = Object.freeze({ firstMs: 30_000, maxMs: 10 * 60_000 });
/** #1550 — a turn's token is handed out again while it has more than this left; nearer its expiry a new one is minted. */
export const GIT_TOKEN_REUSE_MARGIN_MS = 5 * 60_000;
/** #1550 — the most tokens one turn is given over its life (reuse makes one the rule; an hour-long turn needs two). */
export const MAX_GIT_TOKENS_PER_TURN = 4;
/** #1550 — how long an ended entry (`revoked`, `expired`) stays in the ledger before a write drops it. */
export const GIT_TOKEN_LEDGER_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** What a node turn's git token may do: the repository's contents and its pull requests. Nothing else. */
export const GIT_TOKEN_PERMISSIONS = Object.freeze({ contents: 'write', pull_requests: 'write' } as const);
export type GitTokenPermissions = typeof GIT_TOKEN_PERMISSIONS;

const GITHUB_HOST = 'github.com';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * #1646 — a node card with no repository asks for a git token: the reason and the way out, in words git shows the turn
 * (the node's helper puts the refusal on git's stderr). A card its owner placed takes the one repository its channel is
 * mapped to; an admin's `agent place` names one.
 */
export const NO_REPOSITORY_REASON =
  'this card has no repository, so the main host gives it no GitHub token: a card placed on a node pushes only to ' +
  'the one repository its channel is mapped to, and this channel names none (or more than one). Name one owner/repo ' +
  'in the channel topic or purpose and start a new card there, or have an admin place this card with ' +
  '`agent place <node> owner/repo`.';

/**
 * Review round 2 of #1648 (X3) — a card whose repository is still pending at this turn: the main host could not record
 * or save its binding (or the registry could not say yet), so this turn has no repository; the card's next turn binds
 * it again.
 */
export const REPOSITORY_PENDING_REASON =
  'this card’s repository is not bound yet (the main host could not record or save the binding), so the main host ' +
  'gives this turn no GitHub token: send the card another message — its next turn binds the repository again.';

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

export type GitTokenState = 'live' | 'revoked' | 'expired' | 'revoke_pending';

/** What a revocation did: how many tokens GitHub revoked, and how many it refused (kept `revoke_pending`, retried). */
export interface RevokeOutcome {
  readonly revoked: number;
  readonly pending: number;
}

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
  /** The value, kept while it can still be used (live, revoke_pending) — the revoke call needs it. */
  readonly secret?: string;
}

interface LedgerFile {
  version: 1;
  entries: StoredEntry[];
}

/** A turn's binding and the session repository its placement names. */
export interface GitTurn extends TurnBinding {
  readonly repo?: string;
  /** The placement's repository is still pending (review round 2 of #1648, X3): the refusal says so. */
  readonly repoPending?: boolean;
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

/** A token's name in the ledger and in logs: the first 16 hex digits of its SHA-256. */
function tokenId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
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
  if (state !== 'live' && state !== 'revoked' && state !== 'expired' && state !== 'revoke_pending') {
    throw new Error('a git token entry has an unknown state');
  }
  if (r.secret !== undefined && typeof r.secret !== 'string') throw new Error('a git token entry has a bad secret');
  // A token that can still be used must carry the value its revoke needs — the token itself, which its id names (the
  // hash recorded at issue): a copy whose value is missing, empty or altered is damaged — read the other copy — never
  // a token to give up on as expired (round 3), nor one to "revoke" with a wrong value GitHub answers 401 (round 4).
  if (state === 'live' || state === 'revoke_pending') {
    if (typeof r.secret !== 'string' || r.secret === '' || tokenId(r.secret) !== r.id) {
      throw new Error(
        'a usable git token entry has lost the value its revoke needs (missing, or not the token its id names)',
      );
    }
  }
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

/**
 * Work on one key, one at a time in this process: revocations of one ledger file (two never pick the same token), and
 * (#1550) the issues of one turn (concurrent helper requests get one token).
 */
const ledgerQueues = new Map<string, Promise<unknown>>();

function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (ledgerQueues.get(key) ?? Promise.resolve()).then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  ledgerQueues.set(key, settled);
  void settled.then(() => {
    if (ledgerQueues.get(key) === settled) ledgerQueues.delete(key);
  });
  return next;
}

export interface GitCredentialsOptions {
  readonly dataDir: string;
  readonly authority: GitTokenAuthority;
  /** Whether the turn still runs (its turn token is live). */
  readonly isTurnLive: (binding: TurnBinding) => boolean;
  readonly now?: () => number;
  /** Default {@link DEFAULT_REVOKE_RETRY}. */
  readonly revokeRetry?: { readonly firstMs: number; readonly maxMs: number };
}

export class GitCredentials {
  private readonly file: string;
  private readonly authority: GitTokenAuthority;
  private readonly isTurnLive: (binding: TurnBinding) => boolean;
  private readonly now: () => number;
  private readonly retry: { readonly firstMs: number; readonly maxMs: number };
  private retryDelayMs: number;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options: GitCredentialsOptions) {
    this.file = path.join(options.dataDir, GIT_TOKEN_LEDGER_FILE);
    this.authority = options.authority;
    this.isTurnLive = options.isTurnLive;
    this.now = options.now ?? Date.now;
    this.retry = options.revokeRetry ?? DEFAULT_REVOKE_RETRY;
    this.retryDelayMs = this.retry.firstMs;
  }

  /** A token for the session repository of `turn`, or {@link GitCredentialRefusedError}. */
  async issue(turn: GitTurn, request: GitCredentialRequest): Promise<GitCredentialAnswer> {
    const repo = turn.repo && REPO.test(turn.repo) ? turn.repo : undefined;
    if (!repo) throw new GitCredentialRefusedError(turn.repoPending ? REPOSITORY_PENDING_REASON : NO_REPOSITORY_REASON);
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
    // #1550 — one turn's requests one at a time: the second of two concurrent ones finds the first's token.
    return oneAtATime(`${this.file}\u0000${turn.nodeId}\u0000${turn.sessionKey}\u0000${turn.turnId}`, () =>
      this.issueForTurn(turn, repo),
    );
  }

  private async issueForTurn(turn: GitTurn, repo: string): Promise<GitCredentialAnswer> {
    const ofTurn = this.load().entries.filter(
      (e) => e.nodeId === turn.nodeId && e.sessionKey === turn.sessionKey && e.turnId === turn.turnId,
    );
    // #1550 — the turn's live token for this repository, while it has time left: the same one again.
    const reusable = ofTurn.find(
      (e) => e.state === 'live' && e.repo === repo && e.secret && e.expiresAt - this.now() > GIT_TOKEN_REUSE_MARGIN_MS,
    );
    if (reusable?.secret) {
      if (!this.isTurnLive(turn)) throw new GitCredentialRefusedError('the turn ended');
      return { username: 'x-access-token', password: reusable.secret, expiresAt: reusable.expiresAt };
    }
    if (ofTurn.length >= MAX_GIT_TOKENS_PER_TURN) {
      throw new GitCredentialRefusedError(`this turn has had its ${MAX_GIT_TOKENS_PER_TURN} git tokens`);
    }
    const [owner, name] = repo.split('/');
    const minted = await this.authority.mint({ owner, name }, GIT_TOKEN_PERMISSIONS);
    const entry: StoredEntry = {
      id: tokenId(minted.token),
      nodeId: turn.nodeId,
      sessionKey: turn.sessionKey,
      turnId: turn.turnId,
      repo,
      issuedAt: this.now(),
      expiresAt: minted.expiresAt,
      state: 'live',
      secret: minted.token,
    };
    // In the ledger, both copies, before it leaves: a token no record knows of could not be revoked.
    try {
      const ledger = this.load();
      ledger.entries.push(entry);
      // Both copies, or it does not leave: a token only the live file knows is one a damaged live file would hide.
      this.save(ledger, { bothCopies: true });
    } catch (error) {
      // The ledger cannot keep it: it never leaves, and GitHub forgets it now rather than in an hour.
      await this.authority.revoke(minted.token).catch((revokeError: Error) =>
        logger.error('A git token the ledger could not keep was not revoked either; it expires within the hour', {
          id: entry.id,
          error: revokeError?.message,
        }),
      );
      throw error;
    }
    if (!this.isTurnLive(turn)) {
      // The turn ended (or its node was deleted) while GitHub answered: the token never leaves.
      await this.revokeWhere((e) => e.id === entry.id);
      throw new GitCredentialRefusedError('the turn ended');
    }
    logger.info('Git token issued to a node turn', { id: entry.id, nodeId: turn.nodeId, repo });
    return { username: 'x-access-token', password: minted.token, expiresAt: minted.expiresAt };
  }

  /** The turn ended: revoke its tokens. What GitHub revoked, and what it refused (retried on a timer). */
  revokeTurn(binding: TurnBinding): Promise<RevokeOutcome> {
    return this.revokeWhere(
      (e) => e.nodeId === binding.nodeId && e.sessionKey === binding.sessionKey && e.turnId === binding.turnId,
    );
  }

  /** The node was deleted: revoke every token of it. What GitHub revoked, and what it refused (retried on a timer). */
  revokeNode(nodeId: string): Promise<RevokeOutcome> {
    return this.revokeWhere((e) => e.nodeId === nodeId);
  }

  /**
   * At a start (no turn survived the restart): revoke every token still usable that was issued at or before
   * `startedAt` — a turn that began since keeps its own.
   */
  revokeLiveAtStartup(startedAt: number = this.now()): Promise<RevokeOutcome> {
    return this.revokeWhere((e) => e.issuedAt <= startedAt);
  }

  /** The ledger as it is, without any token value. Throws when it cannot be read. */
  entries(): GitTokenEntry[] {
    return this.load().entries.map(withoutSecret);
  }

  /** Stop trying pending revokes again (the services or a test are done with this ledger). */
  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /**
   * Revoke the usable tokens `match` picks; an expired one is marked expired (its value dropped) without a call. A
   * revoke GitHub refuses leaves the token `revoke_pending` and arms the retry.
   */
  private revokeWhere(match: (entry: StoredEntry) => boolean): Promise<RevokeOutcome> {
    return oneAtATime(this.file, async () => {
      const candidates = this.load().entries.filter(
        (e) => (e.state === 'live' || e.state === 'revoke_pending') && match(e),
      );
      let revoked = 0;
      let pending = 0;
      for (const candidate of candidates) {
        if (candidate.expiresAt <= this.now()) {
          this.update(candidate.id, { state: 'expired' });
          continue;
        }
        // The parser refuses a usable entry without its value, so this cannot be missing here.
        const secret = candidate.secret as string;
        try {
          await this.authority.revoke(secret);
          this.update(candidate.id, { state: 'revoked', revokedAt: this.now() });
          revoked += 1;
          logger.info('Git token of a node turn revoked', { id: candidate.id, nodeId: candidate.nodeId });
        } catch (error) {
          this.update(candidate.id, { state: 'revoke_pending' });
          pending += 1;
          logger.warn('GitHub did not revoke a node turn’s git token; tried again on a timer', {
            id: candidate.id,
            error: (error as Error)?.message,
          });
        }
      }
      if (pending > 0) this.armRetry();
      return { revoked, pending };
    });
  }

  /** Try the pending revokes again after the current delay; each attempt that leaves one pending doubles it (bounded). */
  private armRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.retry.maxMs);
      this.revokeWhere((e) => e.state === 'revoke_pending').then(
        (outcome) => {
          if (outcome.pending === 0) this.retryDelayMs = this.retry.firstMs;
        },
        (error: Error) => {
          logger.error('The git token ledger could not be read to retry its pending revokes', { error: error?.name });
          this.armRetry();
        },
      );
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
  }

  private update(id: string, change: { state: GitTokenState; revokedAt?: number }): void {
    const ledger = this.load();
    const index = ledger.entries.findIndex((e) => e.id === id);
    if (index < 0) return;
    const { secret, ...rest } = ledger.entries[index];
    // A pending revoke keeps the value (it is needed to try again); every other end drops it.
    ledger.entries[index] = {
      ...rest,
      ...change,
      ...(change.state === 'revoke_pending' && secret ? { secret } : {}),
    };
    this.save(ledger);
  }

  private load(): LedgerFile {
    return readJsonWithBackup(this.file, parseLedger, { warn }) ?? { version: 1, entries: [] };
  }

  /**
   * Write the ledger, then write it again — which makes the `.bak` this generation too. The `.bak` is never removed:
   * it is the last good copy (review round 3 of #1549). When the second write fails, the `.bak` stays the generation
   * before — it holds every token handed out, since a token leaves only once both copies hold it: with `bothCopies` (a
   * token about to be handed out) this throws, and the token never leaves (round 2). An older `.bak` can only hold an
   * older state of a token (live where the live file says revoked): read from, it revokes once more, which is harmless.
   */
  private save(ledger: LedgerFile, options: { readonly bothCopies?: boolean } = {}): void {
    // #1550 — ended entries past the retention go; a usable one (live, revoke_pending) always stays.
    const cutoff = this.now() - GIT_TOKEN_LEDGER_RETENTION_MS;
    ledger.entries = ledger.entries.filter(
      (e) => e.state === 'live' || e.state === 'revoke_pending' || (e.revokedAt ?? e.expiresAt) > cutoff,
    );
    const write = () =>
      atomicWriteJson(this.file, ledger, {
        warn,
        validatePrevious: (raw) => {
          parseLedger(raw);
          return true;
        },
      });
    write();
    try {
      write();
    } catch (error) {
      logger.warn('The git token ledger is saved, but its .bak could not be refreshed; the .bak before stays', {
        error: (error as Error)?.message,
      });
      if (options.bothCopies) throw error;
    }
  }
}

/** The start's sweep: what it revoked and left pending — and, when neither ledger copy can be read, why. */
export interface SweepOutcome extends RevokeOutcome {
  /** Neither copy of the ledger is usable: the tokens it holds cannot be revoked from it (logged as an error). */
  readonly unrecoverable?: string;
}

/**
 * The start's sweep of the ledger in `dataDir`, whatever the registration switch says (`remote-node-git-sweep.ts`):
 * every token issued at or before `startedAt` that is still usable is revoked; one GitHub refuses stays pending and is
 * tried again on this ledger's timer. A ledger neither copy of which can be read is reported (`unrecoverable`), never
 * taken for an empty one — and nothing in it is marked expired.
 */
export async function sweepGitTokenLedger(
  dataDir: string,
  options: { readonly authority?: GitTokenAuthority; readonly startedAt?: number } = {},
): Promise<SweepOutcome> {
  const credentials = new GitCredentials({
    dataDir,
    authority: options.authority ?? githubAppTokenAuthority(),
    // No turn runs at a start: none of this sweep's tokens is issued for a live one.
    isTurnLive: () => false,
  });
  try {
    return await credentials.revokeLiveAtStartup(options.startedAt);
  } catch (error) {
    const reason = (error as Error)?.message ?? String(error);
    logger.error('The git token ledger cannot be read: the tokens it holds cannot be revoked from it', {
      code: (error as { code?: string })?.code,
      error: reason,
    });
    return { revoked: 0, pending: 0, unrecoverable: reason };
  }
}

/**
 * The authority of the main host's GitHub App (`config.github`): minting needs the App (built on first use; refused
 * when none is set up) and mints only from the host's configured installation (review round 2 of #1648, X2 — a
 * repository of another installation is refused like the ledger's other refusals); revoking needs only the token.
 */
export function githubAppTokenAuthority(): GitTokenAuthority {
  return {
    mint: async (repo, permissions) => {
      const { ForeignInstallationError, getGitHubAppAuth } = await import('../github-auth');
      const auth = getGitHubAppAuth();
      if (!auth) throw new GitCredentialRefusedError('this main host has no GitHub App');
      try {
        return await auth.mintRepositoryToken(repo.owner, repo.name, permissions);
      } catch (error) {
        if (error instanceof ForeignInstallationError) throw new GitCredentialRefusedError(error.message);
        throw error;
      }
    },
    // `DELETE /installation/token` is authenticated by the token itself: no App needed — the start's sweep and the
    // retries revoke with what the ledger holds even after the App's configuration is gone (review round 2 of #1549).
    revoke: async (token) => {
      const { revokeInstallationToken } = await import('../github/api-client');
      await revokeInstallationToken(token);
    },
  };
}
