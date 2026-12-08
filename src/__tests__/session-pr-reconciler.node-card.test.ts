/**
 * RN-7 (#1538) — a node card's PR links. Its checkouts are on its node: the reconcile asks the node which work branches
 * the card's folder holds (and whether a checkout holds a PR's head), then GitHub as for any card — the same links, the
 * same rules. Without node reads (the dispatch switch off), or with its node offline, a node card's PRs are not looked
 * for: this host's folders are never read for it (a node path can name a folder here too).
 */
import { describe, expect, it, vi } from 'vitest';
import { type Checkout, createSessionPrReconciler, type ReconcilerDeps } from '../session-pr-reconciler';

const START = Date.parse('2026-11-03T02:00:00Z');
const FOLDER = '/Users/o/soma-work/card-1';
// The placement names the one repository the card's GitHub lookups may be for (review R2 of #1611, G2 — as its turn's
// git token, RN-4a).
const NODE_SESSION = {
  startedAt: START,
  sessionWorkingDir: FOLDER,
  nodePlacement: { nodeId: 'node_a', workDir: FOLDER, repo: 'A/B' },
};
const nodeCheckout: Checkout = { dir: `${FOLDER}/repo`, owner: 'a', name: 'b', branch: 'feat/x', sha: 'sha1' };

function harness(nodeCheckouts: ReconcilerDeps['nodeCheckouts']) {
  const noted: Array<[string, string, string[]]> = [];
  const deps: ReconcilerDeps = {
    findCheckouts: vi.fn(async () => [] as Checkout[]),
    fetchPulls: vi.fn(async () => [
      {
        html_url: 'https://github.com/a/b/pull/12',
        number: 12,
        state: 'open',
        created_at: '2026-11-03T03:00:00Z',
        head_sha: 'sha1',
      },
    ]),
    containsCommit: vi.fn(async () => false),
    checkedOutElsewhere: vi.fn(async () => false),
    noteLinks: vi.fn((key, links, mode) => {
      noted.push([key, mode, links.map((l: { url: string }) => l.url)]);
      return true;
    }),
    pushCard: vi.fn(),
    isCurrent: vi.fn(() => true),
    now: () => START + 3 * 3600_000,
    minIntervalMs: 0,
    nodeCheckouts,
  };
  const reconcile = createSessionPrReconciler(deps);
  const run = async (session: Record<string, unknown>) => {
    reconcile({ sessionKey: 'S1', session, workingDirectory: FOLDER });
    await reconcile.idle();
  };
  return { deps, noted, run };
}

describe('a node card’s PR links (RN-7)', () => {
  it('are found through its node: its work branches, its head commit — then GitHub as for any card', async () => {
    const node = {
      findCheckouts: vi.fn(async () => [nodeCheckout]),
      containsCommit: vi.fn(async () => true),
    };
    const h = harness(() => node);
    await h.run(NODE_SESSION);
    expect(node.findCheckouts).toHaveBeenCalled();
    expect(node.containsCommit).toHaveBeenCalledWith(`${FOLDER}/repo`, 'sha1');
    expect(h.deps.fetchPulls).toHaveBeenCalledWith('a', 'b', 'feat/x');
    expect(h.noted).toEqual([['S1', 'always', ['https://github.com/a/b/pull/12']]]);
    // Nothing of this host was read for it.
    expect(h.deps.findCheckouts).not.toHaveBeenCalled();
    expect(h.deps.containsCommit).not.toHaveBeenCalled();
  });

  it('without node reads, or its node offline (the read throws): nothing looked for, this host’s folders not read', async () => {
    const none = harness(() => undefined);
    await none.run(NODE_SESSION);
    expect(none.deps.findCheckouts).not.toHaveBeenCalled();
    expect(none.deps.fetchPulls).not.toHaveBeenCalled();
    const offline = harness(() => ({
      findCheckouts: vi.fn(async () => {
        throw new Error('노드 오프라인');
      }),
      containsCommit: vi.fn(async () => false),
    }));
    await offline.run(NODE_SESSION);
    expect(offline.deps.findCheckouts).not.toHaveBeenCalled();
    expect(offline.noted).toEqual([]);
    const unwired = harness(undefined);
    await unwired.run(NODE_SESSION);
    expect(unwired.deps.findCheckouts).not.toHaveBeenCalled();
  });

  it('review R2 of #1611 (G2): GitHub is asked only for the placement’s repository — another one the node names is not looked up', async () => {
    const other: Checkout = { ...nodeCheckout, dir: `${FOLDER}/other`, owner: 'someone', name: 'private-repo' };
    const node = { findCheckouts: vi.fn(async () => [other, nodeCheckout]), containsCommit: vi.fn(async () => true) };
    const h = harness(() => node);
    await h.run(NODE_SESSION);
    expect(h.deps.fetchPulls).toHaveBeenCalledTimes(1);
    expect(h.deps.fetchPulls).toHaveBeenCalledWith('a', 'b', 'feat/x');
  });

  it('review R3 of #1611 (H1): a user placement names no repository — the node’s work branches are looked up as before, and its PR linked', async () => {
    const other: Checkout = { ...nodeCheckout, dir: `${FOLDER}/other`, owner: 'someone', name: 'their-repo' };
    const node = { findCheckouts: vi.fn(async () => [other, nodeCheckout]), containsCommit: vi.fn(async () => true) };
    const h = harness(() => node);
    // `ownNodePlacement` / `placeNewCard` (RN-3): no `repo`.
    await h.run({ ...NODE_SESSION, nodePlacement: { nodeId: 'node_a', workDir: FOLDER } });
    expect(h.deps.fetchPulls).toHaveBeenCalledWith('a', 'b', 'feat/x');
    expect(h.deps.fetchPulls).toHaveBeenCalledWith('someone', 'their-repo', 'feat/x');
    expect(h.noted).toContainEqual(['S1', 'always', ['https://github.com/a/b/pull/12']]);
  });

  it('a main card: this host’s folders, as before', async () => {
    const node = { findCheckouts: vi.fn(async () => [nodeCheckout]), containsCommit: vi.fn(async () => true) };
    const h = harness(() => node);
    await h.run({ startedAt: START, sessionWorkingDir: '/tmp/U1/session_x' });
    expect(h.deps.findCheckouts).toHaveBeenCalled();
    expect(node.findCheckouts).not.toHaveBeenCalled();
  });
});
