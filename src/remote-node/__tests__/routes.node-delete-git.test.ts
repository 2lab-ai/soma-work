/**
 * Review round 1 of #1549 (P1 ③): a node's deletion and its git tokens. Two things are told apart:
 *
 *   - the node is cut off at once (its key, its connections, its turn tokens — as before);
 *   - the GitHub tokens its turns were given are dead only once GitHub revoked them. The delete's answer waits for
 *     GitHub, and says so when a revoke is still pending (the ledger keeps it `revoke_pending` and tries again on a
 *     timer, backing off to a bound).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateNodeKeyPair } from '@soma/remote-node/node-auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import type { GitTokenAuthority } from '../git-credentials';

let dataDir: string;
let main: RoutesServer;
let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn>; revoke: ReturnType<typeof vi.fn> };

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-delete-git-'));
  const bundlePath = path.join(dataDir, 'bundle', 'soma-agent.mjs');
  fs.mkdirSync(path.dirname(bundlePath));
  fs.writeFileSync(bundlePath, '#!/usr/bin/env node\n');
  let n = 0;
  authority = {
    mint: vi.fn(async () => ({ token: `ghs_delete_test_token_${++n}_abcdefghij`, expiresAt: Date.now() + 3_600_000 })),
    revoke: vi.fn(async () => undefined),
  };
  main = await startRoutesServer({ dataDir, bundlePath, gitAuthority: authority });
}, 60_000);

afterEach(async () => {
  main.services.gitCredentials.close();
  await main.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function registerNode(owner: string): Promise<string> {
  const issued = main.services.tokens.issue(owner);
  if (!issued.ok) throw new Error('rate limited');
  const res = await fetch(`${main.url}/api/agent/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: issued.token,
      publicKey: generateNodeKeyPair().publicKey,
      name: 'alice-mbp',
      os: 'darwin',
      arch: 'arm64',
      cores: 12,
      memBytes: 34_359_738_368,
      workRoot: '/Users/alice/soma-work',
    }),
  });
  return ((await res.json()) as { nodeId: string }).nodeId;
}

/** A turn of `nodeId` that got a git token (its turn token live while it was issued). */
async function giveGitToken(nodeId: string, turnId: string): Promise<void> {
  const binding = { nodeId, sessionKey: 'work:C1:1.1', turnId };
  main.services.turnTokens.issue(binding);
  await main.services.gitCredentials.issue(
    { ...binding, repo: 'owner/repo' },
    { protocol: 'https', host: 'github.com' },
  );
}

function deleteNode(nodeId: string): Promise<Response> {
  return fetch(`${main.url}/api/remote-nodes/${nodeId}`, {
    method: 'DELETE',
    headers: { 'x-test-user': 'U_ALICE', 'x-csrf-token': 'good' },
  });
}

describe('a node’s deletion and its git tokens (P1 ③, review round 1 of #1549)', () => {
  it('the answer waits for GitHub’s revoke, and names what it revoked', async () => {
    const nodeId = await registerNode('U_ALICE');
    await giveGitToken(nodeId, 't1');
    let release!: () => void;
    authority.revoke.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));

    let answered = false;
    const pending = deleteNode(nodeId).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(authority.revoke).toHaveBeenCalledTimes(1));
    // The node is already cut off — but GitHub has not answered, so neither has the delete.
    expect(main.services.registry.get(nodeId)?.revokedAt).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answered).toBe(false);

    release();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, gitTokens: { revoked: 1, pending: 0 } });
    expect(body.notice).toBeUndefined();
    expect(main.services.gitCredentials.entries()[0].state).toBe('revoked');
  });

  it('a revoke GitHub refuses: the answer says it is not finished, and the ledger tries again until it is', async () => {
    const nodeId = await registerNode('U_ALICE');
    await giveGitToken(nodeId, 't1');
    authority.revoke.mockRejectedValueOnce(new Error('GitHub API error: 503 Service Unavailable'));

    const res = await deleteNode(nodeId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      gitTokens: { revoked: number; pending: number };
      notice?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.gitTokens).toEqual({ revoked: 0, pending: 1 });
    expect(body.notice).toMatch(/GitHub/);
    expect(main.services.gitCredentials.entries()[0].state).toBe('revoke_pending');

    // Deleting it again tries the pending revoke again (and GitHub answers this time).
    const again = await deleteNode(nodeId);
    expect(((await again.json()) as { gitTokens: unknown }).gitTokens).toEqual({ revoked: 1, pending: 0 });
    expect(main.services.gitCredentials.entries()[0].state).toBe('revoked');
  });
});
