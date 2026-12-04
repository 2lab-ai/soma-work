/**
 * RN-7 (#1538) — a node card's PR links. Its checkouts are on its node: the reconcile asks the node which work branches
 * the card's folder holds (and whether a checkout holds a PR's head), then GitHub as for any card — the same links, the
 * same rules. Without node reads (the dispatch switch off), or with its node offline, a node card's PRs are not looked
 * for: this host's folders are never read for it (a node path can name a folder here too).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  type Checkout,
  checkedOutElsewhereWith,
  createSessionPrReconciler,
  type ReconcilerDeps,
} from '../session-pr-reconciler';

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
    // No placement repository: no GitHub call for the card at all.
    const bare = harness(() => node);
    await bare.run({ ...NODE_SESSION, nodePlacement: { nodeId: 'node_a', workDir: FOLDER } });
    expect(bare.deps.fetchPulls).not.toHaveBeenCalled();
  });

  it('a main card: this host’s folders, as before', async () => {
    const node = { findCheckouts: vi.fn(async () => [nodeCheckout]), containsCommit: vi.fn(async () => true) };
    const h = harness(() => node);
    await h.run({ startedAt: START, sessionWorkingDir: '/tmp/U1/session_x' });
    expect(h.deps.findCheckouts).toHaveBeenCalled();
    expect(node.findCheckouts).not.toHaveBeenCalled();
  });
});

describe('review R1 of #1611 (F5) — "checked out elsewhere" asks the other node cards’ nodes', () => {
  const ASKER = 'S1';
  const mainCard = { startedAt: START, sessionWorkingDir: '/tmp/U2/session_y' };
  const nodeCard = (folder: string) => ({ startedAt: START, nodePlacement: { nodeId: 'node_b', workDir: folder } });
  const same: Checkout = {
    dir: '/Users/o/soma-work/card-2/repo',
    owner: 'A',
    name: 'B',
    branch: 'feat/x',
    sha: 'sha2',
  };
  type Reader = { findCheckouts: () => Promise<Checkout[]>; containsCommit: () => Promise<boolean> };

  function elsewhere(
    others: Array<[string, Record<string, unknown>]>,
    nodeCheckouts: (session: object) => Reader | undefined,
    scanned: Checkout[] = [],
  ) {
    const scan = vi.fn(async () => ({ checkouts: scanned, complete: true }));
    const check = checkedOutElsewhereWith({
      others: (key) => others.filter(([k]) => k !== key).map(([, s]) => s),
      scan,
      nodeCheckouts,
      nodeTimeoutMs: 200,
    });
    return { check, scan };
  }

  it('another node card on the same branch: shared — no PR becomes current twice', async () => {
    const reader = { findCheckouts: vi.fn(async () => [same]), containsCommit: vi.fn(async () => true) };
    const { check, scan } = elsewhere(
      [
        ['S2', nodeCard('/Users/o/soma-work/card-2')],
        ['S3', mainCard],
      ],
      () => reader,
    );
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(true);
    expect(reader.findCheckouts).toHaveBeenCalled();
    // The node card's folders are not scanned on this host; the main card's are.
    expect(scan).toHaveBeenCalledWith(['/tmp/U2/session_y'], expect.any(Number), expect.any(Function));
  });

  it('another node card on another branch: not shared', async () => {
    const other = { ...same, branch: 'feat/y' };
    const reader = { findCheckouts: vi.fn(async () => [other]), containsCommit: vi.fn(async () => true) };
    const { check } = elsewhere([['S2', nodeCard('/Users/o/soma-work/card-2')]], () => reader);
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
  });

  it('a node that cannot answer (offline, refused, too slow): shared', async () => {
    const cases: Array<(session: object) => Reader | undefined> = [
      () => ({
        findCheckouts: async () => Promise.reject(new Error('노드 오프라인')),
        containsCommit: async () => false,
      }),
      () => {
        throw new Error('the card is not its node owner’s');
      },
      () => ({ findCheckouts: () => new Promise<Checkout[]>(() => undefined), containsCommit: async () => false }),
    ];
    for (const nodeCheckouts of cases) {
      const { check } = elsewhere([['S2', nodeCard('/Users/o/soma-work/card-2')]], nodeCheckouts);
      expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(true);
    }
  });

  it('no node reads on this host (a switch off): node cards are not asked and not scanned here', async () => {
    const { check, scan } = elsewhere([['S2', nodeCard('/Users/o/soma-work/card-2')]], () => undefined);
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
    expect(scan).toHaveBeenCalledWith([], expect.any(Number), expect.any(Function));
  });

  it('the asking card itself is never counted', async () => {
    const reader = { findCheckouts: vi.fn(async () => [same]), containsCommit: vi.fn(async () => true) };
    const { check } = elsewhere([[ASKER, nodeCard('/Users/o/soma-work/card-1')]], () => reader);
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
    expect(reader.findCheckouts).not.toHaveBeenCalled();
  });
});
