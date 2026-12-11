/**
 * RN-9 (#1540) × RN-7 (#1538) — a card working in a chosen checkout has its 변경점 (code changes, PR links, the file view,
 * its artifacts) read from that checkout, not from its own folder (which keeps only its uploads). The query names the
 * checkout `{root, path}` as the placement keeps it — under a root the node's owner still allows — and the dirs and paths
 * in it relative to the checkout. Only an agent from `NODE_CHECKOUT_AGENT_VERSION` on is asked such a read; a checkout
 * whose root is no longer allowed is not read at all. Merge condition of PR #1637.
 */
import { describe, expect, it } from 'vitest';
import { NodeReadRefusedError, NodeReadsUnsupportedError } from '../../agent-runtime/node-placement';
import { createNodeCardReads, nodeCardCollect } from '../node-reads';

const SHA = 'c'.repeat(40);
const OWNER = 'U_OWNER';
const ROOT = '/Users/o/src';
const REPO = '/Users/o/src/repo';
const ROW = { owner: OWNER, workRoot: '/Users/o/soma-work', allowedRoots: [ROOT], agentVersion: '0.4.0' };
const CARD = {
  ownerId: OWNER,
  nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/card-1', checkout: { root: ROOT, path: REPO } },
};

function fakeHub(opts: { online?: boolean; checkouts?: boolean } = {}) {
  const asked: Array<Record<string, unknown>> = [];
  const answers: Record<string, unknown> = {
    'checkout-dirs': { dirs: ['.'], complete: true },
    'checkout-read': {
      checkout: {
        id: '0123456789',
        repo: 'owner/repo',
        dir: '.',
        uncommitted: { files: [], additions: 0, deletions: 0 },
        committed: { files: [], additions: 0, deletions: 0, commits: [] },
      },
    },
    checkouts: { checkouts: [{ dir: '.', owner: 'owner', name: 'repo', branch: 'feat/x', sha: SHA }], complete: true },
    contains: { contains: true },
  };
  return {
    asked,
    hub: {
      isOnline: () => opts.online ?? true,
      answersReads: () => true,
      worksInCheckouts: () => opts.checkouts ?? true,
      read: async (_nodeId: string, query: string) => {
        const q = JSON.parse(query) as Record<string, unknown>;
        asked.push(q);
        const answer = answers[q.kind as string];
        return answer === undefined ? Buffer.from('bytes') : Buffer.from(JSON.stringify(answer));
      },
    },
  };
}

describe('RN-9 — a checkout card’s node reads are of its checkout', () => {
  it('its 변경점 reads the checkout: the collect’s folder is the checkout, every query names it', async () => {
    const { hub, asked } = fakeHub();
    const reader = createNodeCardReads({ hub, nodes: () => ROW })(CARD);
    expect(reader.folder).toBe(REPO);
    const collect = nodeCardCollect(reader);
    expect(collect.folder).toBe(REPO);
    expect(await collect.listCheckoutDirs([], 64)).toEqual({ dirs: [REPO], complete: true });
    expect(await collect.checkoutChanges({ dir: REPO, sessionRoot: REPO })).toMatchObject({ repo: 'owner/repo' });
    expect(await reader.findCheckouts()).toEqual([
      { dir: REPO, owner: 'owner', name: 'repo', branch: 'feat/x', sha: SHA },
    ]);
    expect(await reader.containsCommit(REPO, SHA)).toBe(true);
    expect((await reader.readFile('src/a.ts')).toString()).toBe('bytes');
    const checkout = { root: ROOT, path: REPO };
    expect(asked).toEqual([
      { kind: 'checkout-dirs', folder: 'card-1', checkout },
      { kind: 'checkout-read', folder: 'card-1', dir: '.', checkout },
      { kind: 'checkouts', folder: 'card-1', checkout },
      { kind: 'contains', folder: 'card-1', dir: '.', sha: SHA, checkout },
      { kind: 'file', folder: 'card-1', path: 'src/a.ts', max: expect.any(Number), checkout },
    ]);
  });

  it('an artifact is read where it lies: in the checkout, or in the card’s folder (its uploads); else nothing', async () => {
    const { hub, asked } = fakeHub();
    const reader = createNodeCardReads({ hub, nodes: () => ROW })(CARD);
    expect((await reader.artifactBytes(`${REPO}/out/chart.png`))?.toString()).toBe('bytes');
    expect((await reader.artifactBytes('/Users/o/soma-work/card-1/uploads/a.png'))?.toString()).toBe('bytes');
    expect(await reader.artifactBytes('/Users/o/src/other/x.png')).toBeNull();
    expect(asked).toEqual([
      {
        kind: 'file',
        folder: 'card-1',
        path: 'out/chart.png',
        max: expect.any(Number),
        checkout: { root: ROOT, path: REPO },
      },
      { kind: 'file', folder: 'card-1', path: 'uploads/a.png', max: expect.any(Number) },
    ]);
  });

  it('the checkout is read under a root the owner still allows (the one it was chosen under, or one holding it)', async () => {
    const { hub, asked } = fakeHub();
    const reads = createNodeCardReads({ hub, nodes: () => ({ ...ROW, allowedRoots: ['/Users/o'] }) });
    await reads(CARD).listCheckoutDirs();
    expect(asked[0]?.checkout).toEqual({ root: '/Users/o', path: REPO });
    // No allowed root holds it any more: not read at all.
    for (const allowedRoots of [undefined, [], ['/Users/o/other']]) {
      expect(() => createNodeCardReads({ hub, nodes: () => ({ ...ROW, allowedRoots }) })(CARD)).toThrow(
        NodeReadRefusedError,
      );
    }
    // A damaged checkout in the placement: refused, nothing asked.
    const damaged = { ...CARD, nodePlacement: { ...CARD.nodePlacement, checkout: { root: ROOT, path: '/etc' } } };
    expect(() => createNodeCardReads({ hub, nodes: () => ROW })(damaged)).toThrow();
    expect(asked).toHaveLength(1);
  });

  it('review C1: ONE reader checks the root on every query — a root removed after it was made stops the next read', async () => {
    const { hub, asked } = fakeHub();
    let row: typeof ROW & { allowedRoots: string[]; revokedAt?: string } = { ...ROW, allowedRoots: [ROOT] };
    const reader = createNodeCardReads({ hub, nodes: () => row })(CARD);
    await reader.listCheckoutDirs();
    expect(asked).toHaveLength(1);
    // The owner narrows to a root that still holds the checkout: the next query names the root allowed now.
    row = { ...row, allowedRoots: ['/Users/o'] };
    await reader.workBranches();
    expect(asked[1]?.checkout).toEqual({ root: '/Users/o', path: REPO });
    // The owner removes it: the SAME reader sends nothing more — every checkout query is refused.
    row = { ...row, allowedRoots: ['/Users/o/other'] };
    await expect(reader.listCheckoutDirs()).rejects.toThrow(NodeReadRefusedError);
    await expect(reader.checkoutChanges({ dir: REPO, sessionRoot: REPO })).rejects.toThrow(NodeReadRefusedError);
    await expect(reader.workBranches()).rejects.toThrow(NodeReadRefusedError);
    await expect(reader.containsCommit(REPO, SHA)).rejects.toThrow(NodeReadRefusedError);
    await expect(reader.readFile('src/a.ts')).rejects.toThrow(NodeReadRefusedError);
    expect(await reader.artifactBytes(`${REPO}/a.png`)).toBeNull();
    // The node revoked (or its row gone) mid-use: refused as well.
    row = { ...row, allowedRoots: [ROOT], revokedAt: '2026-12-11T00:00:00Z' };
    await expect(reader.listCheckoutDirs()).rejects.toThrow(NodeReadRefusedError);
    expect(asked).toHaveLength(2);
    // Allowed again: read again.
    row = { ...ROW, allowedRoots: [ROOT] };
    await reader.listCheckoutDirs();
    expect(asked[2]?.checkout).toEqual({ root: ROOT, path: REPO });
  });

  it('an agent older than checkouts is never asked: not supported, nothing sent (online by its hello, offline by its row)', async () => {
    const online = fakeHub({ checkouts: false });
    const old = createNodeCardReads({ hub: online.hub, nodes: () => ({ ...ROW, agentVersion: '0.3.0' }) })(CARD);
    expect(old.answersReads()).toBe(false);
    await expect(old.listCheckoutDirs()).rejects.toThrow(NodeReadsUnsupportedError);
    await expect(old.readFile('a')).rejects.toThrow(NodeReadsUnsupportedError);
    expect(await old.artifactBytes(`${REPO}/a.png`)).toBeNull();
    expect(online.asked).toEqual([]);
    const offline = (agentVersion: string | undefined) =>
      createNodeCardReads({ hub: fakeHub({ online: false }).hub, nodes: () => ({ ...ROW, agentVersion }) })(CARD);
    expect(offline('0.3.0').answersReads()).toBe(false);
    expect(offline(undefined).answersReads()).toBe(false);
    expect(offline('0.4.0').answersReads()).toBe(true);
  });
});
