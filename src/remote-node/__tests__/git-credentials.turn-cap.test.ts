/**
 * #1550 (carried, "RN-5 머지 전 필수"): a node turn's git tokens are reused, capped and pruned.
 *
 * - reuse: while a token of the turn for its repository has more than `GIT_TOKEN_REUSE_MARGIN_MS` left, the helper's
 *   next request gets the same token — no new one from GitHub (a `git push` asks several times);
 * - cap: a turn is given at most `MAX_GIT_TOKENS_PER_TURN` tokens over its life; past that, refused;
 * - concurrent requests of one turn mint one token, not one each;
 * - the ledger forgets ended entries (`revoked`, `expired`) older than `GIT_TOKEN_LEDGER_RETENTION_MS` when it is
 *   written — never a usable one.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_TOKEN_LEDGER_FILE,
  GIT_TOKEN_LEDGER_RETENTION_MS,
  GIT_TOKEN_REUSE_MARGIN_MS,
  GitCredentialRefusedError,
  GitCredentials,
  type GitTokenAuthority,
  MAX_GIT_TOKENS_PER_TURN,
} from '../git-credentials';

const TURN = { nodeId: 'node_a', sessionKey: 'work:C1:1.1', turnId: 'turn-1', repo: 'owner/repo' };
const REQUEST = { protocol: 'https', host: 'github.com', path: 'owner/repo.git' };

let dataDir: string;
let now: number;
let minted: number;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };

const credentials = () => new GitCredentials({ dataDir, authority, isTurnLive: () => true, now: () => now });
const ledger = () => JSON.parse(fs.readFileSync(path.join(dataDir, GIT_TOKEN_LEDGER_FILE), 'utf8'));

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-creds-cap-'));
  now = 1_800_000_000_000;
  minted = 0;
  authority = {
    mint: vi.fn(async () => ({ token: `ghs_minted_token_${++minted}_abcdefghij`, expiresAt: now + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe('a node turn’s git tokens: reuse, cap, prune (#1550)', () => {
  it('reuses the turn’s live token while it has time left; a fresh one only near its expiry', async () => {
    const git = credentials();
    const first = await git.issue(TURN, REQUEST);
    const again = await git.issue(TURN, { protocol: 'https', host: 'github.com' });
    expect(again.password).toBe(first.password);
    expect(authority.mint).toHaveBeenCalledTimes(1);
    now += 3_600_000 - GIT_TOKEN_REUSE_MARGIN_MS + 1;
    const fresh = await git.issue(TURN, REQUEST);
    expect(fresh.password).not.toBe(first.password);
    expect(authority.mint).toHaveBeenCalledTimes(2);
    // Another turn of the same session never gets this turn's token.
    const other = await git.issue({ ...TURN, turnId: 'turn-2' }, REQUEST);
    expect(other.password).not.toBe(fresh.password);
  });

  it('concurrent requests of one turn mint one token', async () => {
    const git = credentials();
    const answers = await Promise.all([1, 2, 3, 4].map(() => git.issue(TURN, REQUEST)));
    expect(new Set(answers.map((a) => a.password)).size).toBe(1);
    expect(authority.mint).toHaveBeenCalledTimes(1);
  });

  it('caps the tokens one turn is given over its life', async () => {
    const git = credentials();
    for (let i = 0; i < MAX_GIT_TOKENS_PER_TURN; i += 1) {
      await git.issue(TURN, REQUEST);
      now += 3_600_000; // the token expired: the next request needs a new one
    }
    await expect(git.issue(TURN, REQUEST)).rejects.toBeInstanceOf(GitCredentialRefusedError);
    expect(authority.mint).toHaveBeenCalledTimes(MAX_GIT_TOKENS_PER_TURN);
  });

  it('forgets ended entries past the retention when it writes; never a usable one', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    await git.revokeTurn(TURN);
    const kept = { ...TURN, turnId: 'turn-kept' };
    await git.issue(kept, REQUEST);
    expect(ledger().entries.map((e: { state: string }) => e.state)).toEqual(['revoked', 'live']);
    now += GIT_TOKEN_LEDGER_RETENTION_MS + 1;
    authority.mint.mockImplementation(async () => ({
      token: `ghs_minted_token_${++minted}_abcdefghij`,
      expiresAt: now + 3_600_000,
    }));
    await git.issue({ ...TURN, turnId: 'turn-3' }, REQUEST);
    const states = ledger().entries.map((e: { turnId: string; state: string }) => `${e.turnId}:${e.state}`);
    // The old revoked entry is gone; the usable one (expired by time but never revoked) stays until it is handled.
    expect(states).toEqual(['turn-kept:live', 'turn-3:live']);
  });
});
