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

const writes = vi.hoisted(() => ({ count: 0, failAt: 0 }));
vi.mock('@soma/common/atomic-json', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@soma/common/atomic-json')>();
  return {
    ...actual,
    atomicWriteJson: (...args: Parameters<typeof actual.atomicWriteJson>) => {
      writes.count += 1;
      if (writes.count === writes.failAt) throw new Error('atomic-json: failed to write (the disk said no once)');
      return actual.atomicWriteJson(...args);
    },
  };
});

import { GIT_TOKEN_LEDGER_FILE, GitCredentials } from '../git-credentials';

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
    // And no .bak older than that token is left to hide it.
    const bak = path.join(dataDir, `${GIT_TOKEN_LEDGER_FILE}.bak`);
    if (fs.existsSync(bak)) expect(fs.readFileSync(bak, 'utf8')).toContain('"turnId": "turn-2"');
  });
});
