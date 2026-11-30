/**
 * The node-turn half of the main side's services (#1531, .prd/42 §6 · §8, V2.4 token part · V4a.3): a node's
 * deletion kills its turn tokens at once, and its git tokens are revoked through GitHub with the answer awaited
 * (review round 1 of #1549, P1 ③). The start's sweep of the ledger is not the services' — it runs at the daemon's
 * start whatever the switch says (`src/remote-node-git-sweep.ts`, P1 ④).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GIT_TOKEN_LEDGER_FILE, type GitTokenAuthority } from '../git-credentials';
import { createRemoteNodeServices } from '../services';

let dataDir: string;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-services-'));
  let n = 0;
  authority = {
    mint: vi.fn(async () => ({ token: `ghs_services_token_${++n}_abcdefghij`, expiresAt: Date.now() + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('remote node services — node-turn tokens', () => {
  it('a deleted node’s turn tokens die now; its git tokens are revoked when asked, and the answer waits for GitHub', async () => {
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    const a = { nodeId: 'node_a', sessionKey: 's1', turnId: 't1' };
    const b = { nodeId: 'node_b', sessionKey: 's2', turnId: 't2' };
    const tokenA = services.turnTokens.issue(a);
    const tokenB = services.turnTokens.issue(b);
    await services.gitCredentials.issue({ ...a, repo: 'o/r' }, { protocol: 'https', host: 'github.com' });
    await services.gitCredentials.issue({ ...b, repo: 'o/r' }, { protocol: 'https', host: 'github.com' });

    services.hub.revoke('node_a');

    expect(services.turnTokens.check(tokenA, a).ok).toBe(false);
    expect(services.turnTokens.check(tokenB, b).ok).toBe(true);
    expect(await services.revokeNodeGitTokens('node_a')).toEqual({ revoked: 1, pending: 0 });
    expect(authority.revoke).toHaveBeenCalledWith('ghs_services_token_1_abcdefghij');
    expect(authority.revoke).not.toHaveBeenCalledWith('ghs_services_token_2_abcdefghij');
    services.gitCredentials.close();
  });

  it('creating the services sweeps nothing: the start’s sweep is the daemon’s, switch or no switch', async () => {
    const first = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    const a = { nodeId: 'node_a', sessionKey: 's1', turnId: 't1' };
    first.turnTokens.issue(a);
    await first.gitCredentials.issue({ ...a, repo: 'o/r' }, { protocol: 'https', host: 'github.com' });
    // Loaded later (the web server, behind the switch), the services must not revoke a token a turn holds.
    const again = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(authority.revoke).not.toHaveBeenCalled();
    expect(again.gitCredentials.entries()[0].state).toBe('live');
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, GIT_TOKEN_LEDGER_FILE), 'utf8')).entries[0].state).toBe(
      'live',
    );
  });

  it('the services hand a node-turn port to whoever wires it — nothing in production does before RN-5', () => {
    const services = createRemoteNodeServices({ dataDir, gitAuthority: authority });
    expect(typeof services.nodeTurns.prepare).toBe('function');
  });
});
