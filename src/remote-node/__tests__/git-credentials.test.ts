/**
 * Git credentials for a node turn (#1531, .prd/42 §6, D2 · R8 — V4a.3): a GitHub App installation token narrowed to
 * the session's repository (contents and pull requests only), issued only while the turn lives, recorded in a ledger
 * on the main side's disk, and revoked through GitHub's API when the turn ends, its node is deleted, or the main side
 * starts again.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_TOKEN_LEDGER_FILE,
  GIT_TOKEN_PERMISSIONS,
  GitCredentialRefusedError,
  GitCredentials,
  type GitTokenAuthority,
} from '../git-credentials';

const TURN = { nodeId: 'node_a', sessionKey: 'work:C1:1.1', turnId: 'turn-1', repo: 'owner/repo' };
const REQUEST = { protocol: 'https', host: 'github.com', path: 'owner/repo.git' };

let dataDir: string;
let now: number;
let minted: number;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };
let live: Set<string>;

const key = (b: { nodeId: string; sessionKey: string; turnId: string }) => `${b.nodeId} ${b.sessionKey} ${b.turnId}`;

function credentials() {
  return new GitCredentials({ dataDir, authority, isTurnLive: (b) => live.has(key(b)), now: () => now });
}

function ledger() {
  return JSON.parse(fs.readFileSync(path.join(dataDir, GIT_TOKEN_LEDGER_FILE), 'utf8'));
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-creds-'));
  now = 1_800_000_000_000;
  minted = 0;
  live = new Set([key(TURN)]);
  authority = {
    mint: vi.fn(async () => ({ token: `ghs_minted_token_${++minted}_abcdefghij`, expiresAt: now + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('GitCredentials', () => {
  it('asks GitHub for a token of the session repository only, with contents and pull requests only', async () => {
    expect(GIT_TOKEN_PERMISSIONS).toEqual({ contents: 'write', pull_requests: 'write' });
    const answer = await credentials().issue(TURN, REQUEST);
    expect(answer).toEqual({
      username: 'x-access-token',
      password: 'ghs_minted_token_1_abcdefghij',
      expiresAt: now + 3_600_000,
    });
    expect(authority.mint).toHaveBeenCalledTimes(1);
    expect(authority.mint).toHaveBeenCalledWith(
      { owner: 'owner', name: 'repo' },
      { contents: 'write', pull_requests: 'write' },
    );
  });

  it.each([
    ['without a path (the session repository is what it gets)', { protocol: 'https', host: 'github.com' }],
    ['with the path written differently', { protocol: 'https', host: 'github.com', path: '/Owner/Repo/' }],
  ])('is issued %s', async (_label, request) => {
    await credentials().issue(TURN, request);
    expect(authority.mint).toHaveBeenCalledWith({ owner: 'owner', name: 'repo' }, GIT_TOKEN_PERMISSIONS);
  });

  it.each([
    ['another repository', TURN, { ...REQUEST, path: 'owner/other.git' }],
    ['another owner', TURN, { ...REQUEST, path: 'evil/repo.git' }],
    ['another host', TURN, { ...REQUEST, host: 'gitlab.com' }],
    ['plain http', TURN, { ...REQUEST, protocol: 'http' }],
    ['a session without a repository', { ...TURN, repo: undefined }, REQUEST],
    ['a turn that is not live', { ...TURN, turnId: 'turn-ended' }, REQUEST],
  ])('refuses %s, and asks GitHub for nothing', async (_label, turn, request) => {
    await expect(credentials().issue(turn, request)).rejects.toBeInstanceOf(GitCredentialRefusedError);
    expect(authority.mint).not.toHaveBeenCalled();
  });

  it('records every token in the ledger (0600, hash id, no value once revoked)', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    const file = path.join(dataDir, GIT_TOKEN_LEDGER_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const [entry] = ledger().entries;
    expect(entry).toMatchObject({
      nodeId: 'node_a',
      sessionKey: 'work:C1:1.1',
      turnId: 'turn-1',
      repo: 'owner/repo',
      issuedAt: now,
      expiresAt: now + 3_600_000,
      state: 'live',
    });
    expect(entry.id).toMatch(/^[0-9a-f]{16}$/);
    expect(entry.id).not.toContain('ghs_');
    // Live: the value stays — the revoke call needs it.
    expect(entry.secret).toBe('ghs_minted_token_1_abcdefghij');
    expect(git.entries().every((e) => !('secret' in e))).toBe(true);
  });

  it('the turn’s end revokes its tokens through GitHub (DELETE /installation/token) and forgets their values', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    await git.issue(TURN, REQUEST);
    const other = { ...TURN, turnId: 'turn-2' };
    live.add(key(other));
    await git.issue(other, REQUEST);
    expect(await git.revokeTurn(TURN)).toBe(2);
    expect(authority.revoke.mock.calls.map(([t]) => t)).toEqual([
      'ghs_minted_token_1_abcdefghij',
      'ghs_minted_token_2_abcdefghij',
    ]);
    const entries = ledger().entries;
    expect(entries.map((e: { state: string }) => e.state)).toEqual(['revoked', 'revoked', 'live']);
    expect(entries.slice(0, 2).every((e: { secret?: string }) => e.secret === undefined)).toBe(true);
    expect(JSON.stringify(entries.slice(0, 2))).not.toContain('ghs_');
  });

  it('a node’s deletion revokes every token of that node', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    const elsewhere = { ...TURN, nodeId: 'node_b', turnId: 'turn-b' };
    live.add(key(elsewhere));
    await git.issue(elsewhere, REQUEST);
    expect(await git.revokeNode('node_a')).toBe(1);
    expect(authority.revoke.mock.calls.map(([t]) => t)).toEqual(['ghs_minted_token_1_abcdefghij']);
    expect(ledger().entries.map((e: { state: string }) => e.state)).toEqual(['revoked', 'live']);
  });

  it('survives a restart, and the start revokes every token still live (no turn outlives the main side)', async () => {
    await credentials().issue(TURN, REQUEST);
    const restarted = credentials();
    expect(restarted.entries()).toEqual([expect.objectContaining({ turnId: 'turn-1', state: 'live' })]);
    expect(await restarted.revokeLiveAtStartup()).toBe(1);
    expect(authority.revoke).toHaveBeenCalledWith('ghs_minted_token_1_abcdefghij');
    expect(ledger().entries[0].state).toBe('revoked');
    expect(fs.existsSync(path.join(dataDir, `${GIT_TOKEN_LEDGER_FILE}.bak`))).toBe(true);
  });

  it('a revoke GitHub refuses stays revoke_failed (value kept) and is tried again; an expired one is just expired', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    authority.revoke.mockRejectedValueOnce(new Error('GitHub 503'));
    expect(await git.revokeTurn(TURN)).toBe(0);
    expect(ledger().entries[0]).toMatchObject({ state: 'revoke_failed', secret: 'ghs_minted_token_1_abcdefghij' });
    expect(await git.revokeLiveAtStartup()).toBe(1);
    expect(ledger().entries[0].state).toBe('revoked');

    const late = { ...TURN, turnId: 'turn-late' };
    live.add(key(late));
    await git.issue(late, REQUEST);
    now += 3_600_001;
    authority.revoke.mockClear();
    expect(await credentials().revokeLiveAtStartup()).toBe(0);
    expect(authority.revoke).not.toHaveBeenCalled();
    expect(ledger().entries[1]).toMatchObject({ state: 'expired' });
    expect(ledger().entries[1].secret).toBeUndefined();
  });

  it('a damaged ledger falls back to its .bak', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    await git.issue(TURN, REQUEST);
    fs.writeFileSync(path.join(dataDir, GIT_TOKEN_LEDGER_FILE), '{broken');
    expect(credentials().entries()).toHaveLength(1);
  });
});
