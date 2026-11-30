/**
 * Review round 2 of #1549 (P1 ③): a git token leaves only once BOTH ledger copies hold it. The ledger write is made
 * twice (the second makes the `.bak` this generation); when only the second write fails, the token is not handed
 * out — it is revoked through GitHub and the request is refused. Only that one write fails here: the directory stays
 * writable, so nothing else about the ledger is in the way.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** `failAt`: that one write fails. `failFrom`: every write from that one on fails (a disk that stays bad). */
const writes = vi.hoisted(() => ({ count: 0, failAt: 0, failFrom: 0 }));
vi.mock('@soma/common/atomic-json', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@soma/common/atomic-json')>();
  return {
    ...actual,
    atomicWriteJson: (...args: Parameters<typeof actual.atomicWriteJson>) => {
      writes.count += 1;
      if (writes.count === writes.failAt || (writes.failFrom > 0 && writes.count >= writes.failFrom)) {
        throw new Error('atomic-json: failed to write (the disk said no)');
      }
      return actual.atomicWriteJson(...args);
    },
  };
});

import { GIT_TOKEN_LEDGER_FILE, GitCredentials, sweepGitTokenLedger } from '../git-credentials';

const TURN = { nodeId: 'node_a', sessionKey: 'work:C1:1.1', turnId: 'turn-1', repo: 'owner/repo' };
const REQUEST = { protocol: 'https', host: 'github.com', path: 'owner/repo.git' };

let dataDir: string;
let minted: number;
const authority = { mint: vi.fn(), revoke: vi.fn(async (_token: string) => undefined) };

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-creds-bak-'));
  minted = 0;
  writes.count = 0;
  writes.failAt = 0;
  writes.failFrom = 0;
  authority.mint.mockImplementation(async () => ({
    token: `ghs_backup_test_token_${++minted}_abcdefghij`,
    expiresAt: Date.now() + 3_600_000,
  }));
  authority.revoke.mockClear();
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function credentials() {
  return new GitCredentials({ dataDir, authority, isTurnLive: () => true });
}

describe('a git token and the two ledger copies (P1 ③, review round 2 of #1549)', () => {
  it('both writes succeed: the token is handed out, and both copies know it', async () => {
    const answer = await credentials().issue(TURN, REQUEST);
    expect(answer.password).toBe('ghs_backup_test_token_1_abcdefghij');
    for (const file of [GIT_TOKEN_LEDGER_FILE, `${GIT_TOKEN_LEDGER_FILE}.bak`]) {
      expect(fs.readFileSync(path.join(dataDir, file), 'utf8')).toContain('"turnId": "turn-1"');
    }
  });

  it('only the second write fails: no token leaves — GitHub revokes it and the request is refused', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    authority.revoke.mockClear();
    // The next issue's first write lands; its second (the one that makes the .bak this generation) fails.
    writes.failAt = writes.count + 2;
    const second = git.issue({ ...TURN, turnId: 'turn-2' }, REQUEST);
    await expect(second).rejects.toThrow();
    expect(writes.count).toBeGreaterThanOrEqual(writes.failAt);
    expect(authority.revoke).toHaveBeenCalledWith('ghs_backup_test_token_2_abcdefghij');
  });
});

const LIVE = () => path.join(dataDir, GIT_TOKEN_LEDGER_FILE);
const BAK = () => path.join(dataDir, `${GIT_TOKEN_LEDGER_FILE}.bak`);

/**
 * Review round 3 of #1549: the ledger never loses the ability to revoke a token it handed out — not by dropping its
 * last good copy, and not by reading a copy that lost a token's value as if nothing were wrong.
 */
describe('the ledger never loses a token it handed out (P1, review round 3 of #1549)', () => {
  it('A issued; B’s second write fails (and the disk stays bad); the primary then breaks — the start still revokes A', async () => {
    const git = credentials();
    await git.issue(TURN, REQUEST);
    // From B's second write on, every write fails: nothing may repair the copies behind the test's back.
    writes.failFrom = writes.count + 2;
    await expect(git.issue({ ...TURN, turnId: 'turn-2' }, REQUEST)).rejects.toThrow();
    expect(authority.revoke).toHaveBeenCalledWith('ghs_backup_test_token_2_abcdefghij');
    git.close();
    writes.failFrom = 0;
    authority.revoke.mockClear();

    // The live file is damaged; A must still be found — its last good copy was kept.
    fs.writeFileSync(LIVE(), '{broken');
    const swept = await sweepGitTokenLedger(dataDir, { authority });
    expect(authority.revoke).toHaveBeenCalledWith('ghs_backup_test_token_1_abcdefghij');
    expect(swept).toMatchObject({ revoked: 1 });
  });

  it('a live entry that lost its value in the primary makes that copy damaged: the good backup revokes it', async () => {
    await credentials().issue(TURN, REQUEST);
    // The field is dropped from the primary only (a partial hand edit, a bad tool) — the backup is intact.
    const primary = JSON.parse(fs.readFileSync(LIVE(), 'utf8'));
    delete primary.entries[0].secret;
    fs.writeFileSync(LIVE(), JSON.stringify(primary));
    authority.revoke.mockClear();

    const swept = await sweepGitTokenLedger(dataDir, { authority });
    expect(authority.revoke).toHaveBeenCalledWith('ghs_backup_test_token_1_abcdefghij');
    expect(swept).toMatchObject({ revoked: 1, pending: 0 });
    expect(swept.unrecoverable).toBeUndefined();
  });

  it.each([
    ['live', { state: 'live' }],
    ['revoke_pending', { state: 'revoke_pending' }],
  ])('a %s entry without its value in both copies: an explicit unrecoverable error — never “expired”', async (_label, change) => {
    await credentials().issue(TURN, REQUEST);
    for (const file of [LIVE(), BAK()]) {
      const copy = JSON.parse(fs.readFileSync(file, 'utf8'));
      copy.entries[0] = { ...copy.entries[0], ...change };
      delete copy.entries[0].secret;
      fs.writeFileSync(file, JSON.stringify(copy));
    }
    authority.revoke.mockClear();

    const swept = await sweepGitTokenLedger(dataDir, { authority });
    expect(swept).toMatchObject({ revoked: 0, pending: 0 });
    expect(swept.unrecoverable).toMatch(/unusable|cannot|value/i);
    expect(authority.revoke).not.toHaveBeenCalled();
    // Nothing was rewritten as expired: both copies are as they were.
    for (const file of [LIVE(), BAK()]) {
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries[0].state).toBe(change.state);
    }
  });
});

/**
 * Review round 4 of #1549: a usable entry's value is the token itself only when its SHA-256 prefix is the `id` recorded
 * at issue. A value that does not match (empty, one character changed) makes that copy damaged: revoking with it would
 * get GitHub's 401 — read as "already dead" — while the real token lives on, and the good copy would be overwritten.
 */
describe('a usable entry whose value does not match its id is a damaged copy (P1, review round 4 of #1549)', () => {
  const ORIGINAL = 'ghs_backup_test_token_1_abcdefghij';
  const corrupt = (value: string) => `${value.slice(0, 10)}X${value.slice(11)}`;

  it.each([
    ['emptied', () => ''],
    ['one character changed', () => corrupt(ORIGINAL)],
  ])('primary value %s + a good backup: revoked with the right value from the backup', async (_label, damaged) => {
    await credentials().issue(TURN, REQUEST);
    const primary = JSON.parse(fs.readFileSync(LIVE(), 'utf8'));
    primary.entries[0].secret = damaged();
    fs.writeFileSync(LIVE(), JSON.stringify(primary));
    const backupBefore = fs.readFileSync(BAK(), 'utf8');
    authority.revoke.mockClear();
    let backupAtRevoke = '';
    authority.revoke.mockImplementation(async () => {
      backupAtRevoke = fs.readFileSync(BAK(), 'utf8');
    });

    const swept = await sweepGitTokenLedger(dataDir, { authority });
    expect(authority.revoke.mock.calls.map(([t]) => t)).toEqual([ORIGINAL]);
    expect(swept).toMatchObject({ revoked: 1, pending: 0 });
    expect(swept.unrecoverable).toBeUndefined();
    // The good copy was untouched until the revoke succeeded.
    expect(backupAtRevoke).toBe(backupBefore);
  });

  it('both copies’ values do not match: unrecoverable, no GitHub call, neither file rewritten', async () => {
    await credentials().issue(TURN, REQUEST);
    for (const file of [LIVE(), BAK()]) {
      const copy = JSON.parse(fs.readFileSync(file, 'utf8'));
      copy.entries[0].secret = corrupt(ORIGINAL);
      fs.writeFileSync(file, JSON.stringify(copy));
    }
    const before = [fs.readFileSync(LIVE(), 'utf8'), fs.readFileSync(BAK(), 'utf8')];
    authority.revoke.mockClear();

    const swept = await sweepGitTokenLedger(dataDir, { authority });
    expect(swept).toMatchObject({ revoked: 0, pending: 0 });
    expect(swept.unrecoverable).toBeDefined();
    expect(authority.revoke).not.toHaveBeenCalled();
    expect([fs.readFileSync(LIVE(), 'utf8'), fs.readFileSync(BAK(), 'utf8')]).toEqual(before);
  });
});
