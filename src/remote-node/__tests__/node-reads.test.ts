/**
 * RN-7 (#1538, R9 · R21, V7.1) — the main side's reader of a node card's folder. Before anything is asked of the node:
 * the card's node is registered and not deleted, its owner is the card's owner (never someone else's card on a personal
 * node — the node's facts are about the owner's own folder only), and the card's folder is below the node's work root.
 * The query names that folder relative to the root and paths relative to the folder; no main path crosses. The node's
 * answer is decoded strictly; an offline node is said as such ("노드 오프라인"), never as "no changes".
 */
import { describe, expect, it } from 'vitest';
import { NodeOfflineError, NodeReadRefusedError, NodeReadsUnsupportedError } from '../../agent-runtime/node-placement';
import { NodeReadError } from '../hub';
import { createNodeCardReads } from '../node-reads';

const SHA = 'c'.repeat(40);
const OWNER = 'U_OWNER';
const ROW = { owner: OWNER, workRoot: '/Users/o/soma-work' };
const CARD = { ownerId: OWNER, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/card-1' } };

function fakeHub(answers: Record<string, unknown> = {}, opts: { online?: boolean; fail?: NodeReadError } = {}) {
  const asked: Array<{ nodeId: string; query: Record<string, unknown> }> = [];
  return {
    asked,
    hub: {
      isOnline: () => opts.online ?? true,
      read: async (nodeId: string, query: string) => {
        const q = JSON.parse(query) as Record<string, unknown>;
        asked.push({ nodeId, query: q });
        if (opts.fail) throw opts.fail;
        const answer = answers[q.kind as string];
        return Buffer.isBuffer(answer) ? answer : Buffer.from(JSON.stringify(answer));
      },
    },
  };
}

describe('the node card reader (RN-7)', () => {
  it('refuses before asking: no placement, a node not registered or deleted, another owner, a folder outside the root', () => {
    const { hub, asked } = fakeHub();
    const reads = createNodeCardReads({
      hub,
      nodes: (id) => (id === 'node_a' ? ROW : id === 'node_gone' ? { ...ROW, revokedAt: 'x' } : undefined),
    });
    const refused = [
      { ownerId: OWNER },
      { ...CARD, nodePlacement: { nodeId: 'node_b', workDir: CARD.nodePlacement.workDir } },
      { ...CARD, nodePlacement: { nodeId: 'node_gone', workDir: CARD.nodePlacement.workDir } },
      { ...CARD, ownerId: 'U_SOMEONE_ELSE' },
      { ...CARD, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/elsewhere' } },
      { ...CARD, nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work' } },
    ];
    for (const card of refused) expect(() => reads(card), JSON.stringify(card)).toThrow(NodeReadRefusedError);
    expect(asked).toEqual([]);
  });

  it('names the folder relative to the work root, the checkout relative to the folder; answers in node paths', async () => {
    const checkout = {
      id: '0123456789',
      repo: 'owner/repo',
      dir: 'repo',
      uncommitted: { files: [], additions: 0, deletions: 0 },
      committed: { files: [], additions: 0, deletions: 0, commits: [] },
    };
    const { hub, asked } = fakeHub({
      'checkout-dirs': { dirs: ['repo'], complete: true },
      'checkout-read': { checkout },
      checkouts: {
        checkouts: [{ dir: 'repo', owner: 'owner', name: 'repo', branch: 'feat/x', sha: SHA }],
        complete: false,
      },
      contains: { contains: true },
      file: Buffer.from('bytes'),
    });
    const reader = createNodeCardReads({ hub, nodes: () => ROW })(CARD);
    expect(reader.folder).toBe('/Users/o/soma-work/card-1');
    expect(await reader.listCheckoutDirs()).toEqual({ dirs: ['/Users/o/soma-work/card-1/repo'], complete: true });
    expect(
      await reader.checkoutChanges({
        dir: '/Users/o/soma-work/card-1/repo',
        sessionRoot: reader.folder,
        sessionStartedAt: 5,
        prHeads: [{ repo: 'owner/repo', headSha: SHA }],
        commits: { since: 5, skip: new Set([SHA]) },
      }),
    ).toEqual(checkout);
    expect(await reader.findCheckouts()).toEqual([
      { dir: '/Users/o/soma-work/card-1/repo', owner: 'owner', name: 'repo', branch: 'feat/x', sha: SHA },
    ]);
    expect(await reader.containsCommit('/Users/o/soma-work/card-1/repo', SHA)).toBe(true);
    expect((await reader.readFile('repo/a.txt')).toString()).toBe('bytes');
    expect(asked.map((a) => a.nodeId)).toEqual(Array(5).fill('node_a'));
    expect(asked.map((a) => a.query)).toEqual([
      { kind: 'checkout-dirs', folder: 'card-1' },
      {
        kind: 'checkout-read',
        folder: 'card-1',
        dir: 'repo',
        startedAt: 5,
        commits: { since: 5, skip: [SHA] },
        prHeads: [{ repo: 'owner/repo', headSha: SHA }],
      },
      { kind: 'checkouts', folder: 'card-1' },
      { kind: 'contains', folder: 'card-1', dir: 'repo', sha: SHA },
      { kind: 'file', folder: 'card-1', path: 'repo/a.txt', max: expect.any(Number) },
    ]);
    // Nothing of the main side in any query.
    expect(JSON.stringify(asked)).not.toContain(process.cwd());
    // Review R2 of #1611 (G1): the work branches with whether the node's scan read every folder.
    expect((await reader.workBranches()).complete).toBe(false);
  });

  it('a checkout or a file outside the card folder is refused here, before the node is asked', async () => {
    const { hub, asked } = fakeHub();
    const reader = createNodeCardReads({ hub, nodes: () => ROW })(CARD);
    await expect(reader.checkoutChanges({ dir: '/Users/o/soma-work/card-2/repo' })).rejects.toThrow(
      NodeReadRefusedError,
    );
    await expect(reader.containsCommit('/Users/o/soma-work/card-2/repo', SHA)).rejects.toThrow(NodeReadRefusedError);
    for (const p of ['../card-2/x', '/etc/passwd', 'a/../../b', '']) {
      await expect(reader.readFile(p), p).rejects.toThrow(NodeReadRefusedError);
    }
    expect(asked).toEqual([]);
  });

  it('an offline node: NodeOfflineError ("노드 오프라인"); a refusal: NodeReadRefusedError; an answer off its shape: refused', async () => {
    const offline = createNodeCardReads({
      hub: fakeHub({}, { online: false, fail: new NodeReadError('offline', 'node node_a is not online') }).hub,
      nodes: () => ROW,
    })(CARD);
    expect(offline.online()).toBe(false);
    const error = await offline.listCheckoutDirs().catch((e) => e);
    expect(error).toBeInstanceOf(NodeOfflineError);
    expect(error.message).toBe('노드 오프라인');
    const refusing = createNodeCardReads({
      hub: fakeHub({}, { fail: new NodeReadError('refused', 'the path leaves the card folder') }).hub,
      nodes: () => ROW,
    })(CARD);
    await expect(refusing.readFile('a')).rejects.toThrow(NodeReadRefusedError);
    // Review R1 of #1611 (F1): a node whose agent predates the reads — said as not supported, nothing sent.
    const old = createNodeCardReads({
      hub: {
        ...fakeHub({}, { fail: new NodeReadError('unsupported', 'node node_a runs agent 0.1.0') }).hub,
        answersReads: () => false,
      },
      nodes: () => ROW,
    })(CARD);
    expect(old.answersReads()).toBe(false);
    await expect(old.readFile('a')).rejects.toThrow(NodeReadsUnsupportedError);
    // Review R2 of #1611 (G4): offline, the node's stored hello says whether its agent answers reads — nothing is sent.
    const stored = (agentVersion?: string) =>
      createNodeCardReads({
        hub: fakeHub({}, { online: false }).hub,
        nodes: () => ({ ...ROW, ...(agentVersion ? { agentVersion } : {}) }),
      })(CARD);
    expect(stored('0.1.0').answersReads()).toBe(false);
    expect(stored(undefined).answersReads()).toBe(false);
    expect(stored('0.2.0').answersReads()).toBe(true);
    const lying = createNodeCardReads({
      hub: fakeHub({ 'checkout-dirs': { dirs: ['../../etc'], complete: true } }).hub,
      nodes: () => ROW,
    })(CARD);
    await expect(lying.listCheckoutDirs()).rejects.toThrow();
  });
});
