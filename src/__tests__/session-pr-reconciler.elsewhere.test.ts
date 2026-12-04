/**
 * RN-7, review R2 of #1611 (G1) — "checked out elsewhere" (does another live card check out the branch a new PR is
 * for?). The main cards' folders are scanned here; the other node cards are asked through their nodes, one card at a
 * time per node (a node holds only so many answers at once). A card that cannot be asked at all (its node deleted,
 * another owner's) is skipped. A node that cannot answer — offline, an agent from before the reads, too slow — or a scan
 * it says was cut short is judged by what is last known of that card: its stored change document's checkouts (repo and
 * branch), else its placement's repository. Nothing known: not shared. So one sleeping Mac no longer keeps every card
 * on the host from making its new PR current.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  type Checkout,
  checkedOutElsewhereWith,
  createSessionPrReconciler,
  type ReconcilerDeps,
} from '../session-pr-reconciler';

const START = Date.parse('2026-11-03T02:00:00Z');
const ASKER = 'S1';
const MAIN_CARD = { startedAt: START, sessionWorkingDir: '/tmp/U2/session_y' };

type Reader = NonNullable<ReturnType<NonNullable<ReconcilerDeps['nodeCheckouts']>>>;
type Card = { conversationId: string };

function nodeCard(conversationId: string, nodeId = 'node_b', repo?: string): Record<string, unknown> {
  return {
    conversationId,
    startedAt: START,
    nodePlacement: { nodeId, workDir: `/Users/o/soma-work/${conversationId}`, ...(repo ? { repo } : {}) },
  };
}

function branchOn(owner: string, name: string, branch: string): Checkout {
  return { dir: '/Users/o/soma-work/x/repo', owner, name, branch, sha: 'sha2' };
}

function answering(checkouts: Checkout[], options: { complete?: boolean; online?: boolean } = {}): Reader {
  return {
    nodeId: 'node_b',
    online: () => options.online ?? true,
    workBranches: vi.fn(async () => ({ checkouts, complete: options.complete ?? true })),
    findCheckouts: vi.fn(async () => checkouts),
    containsCommit: vi.fn(async () => false),
  };
}

function failing(): Reader {
  return {
    nodeId: 'node_b',
    online: () => true,
    workBranches: async () => Promise.reject(new Error('the agent predates the reads')),
    findCheckouts: async () => [],
    containsCommit: async () => false,
  };
}

function elsewhere(
  others: Array<[string, Record<string, unknown>]>,
  readerOf: (card: Card) => Reader | undefined,
  known: Record<string, Array<{ repo: string; branch?: string }>> = {},
) {
  const scan = vi.fn(async () => ({ checkouts: [] as Checkout[], complete: true }));
  const check = checkedOutElsewhereWith({
    others: (key) => others.filter(([k]) => k !== key).map(([, s]) => s),
    scan,
    nodeCheckouts: (card) => readerOf(card as Card),
    lastKnown: (card) => known[(card as Card).conversationId],
    nodeTimeoutMs: 200,
  });
  return { check, scan };
}

/** The reconcile of a main card whose new PR #12 is on a/b#feat/x, with `check` as its "checked out elsewhere". */
function mainReconcile(check: ReconcilerDeps['checkedOutElsewhere']) {
  const noted: Array<[string, string, string[]]> = [];
  const reconcile = createSessionPrReconciler({
    findCheckouts: vi.fn(async () => [
      { dir: '/tmp/U1/session_x/b', owner: 'a', name: 'b', branch: 'feat/x', sha: 'sha1' },
    ]),
    fetchPulls: vi.fn(async () => [
      {
        html_url: 'https://github.com/a/b/pull/12',
        number: 12,
        state: 'open',
        created_at: '2026-11-03T03:00:00Z',
        head_sha: 'sha1',
      },
    ]),
    containsCommit: vi.fn(async () => true),
    checkedOutElsewhere: check,
    noteLinks: vi.fn((key: string, links: Array<{ url: string }>, mode: string) => {
      noted.push([key, mode, links.map((l) => l.url)]);
      return true;
    }),
    pushCard: vi.fn(),
    isCurrent: vi.fn(() => true),
    now: () => START + 3 * 3600_000,
    minIntervalMs: 0,
  });
  return {
    noted,
    run: async () => {
      reconcile({
        sessionKey: ASKER,
        session: { startedAt: START, sessionWorkingDir: '/tmp/U1/session_x' },
        workingDirectory: '/tmp/U1/session_x',
      });
      await reconcile.idle();
    },
  };
}

describe('review R2 of #1611 (G1) — "checked out elsewhere" and the other node cards', () => {
  it('a node card answers the same branch: shared; another branch: not — its folders never scanned here', async () => {
    const same = elsewhere(
      [
        ['S2', nodeCard('c2')],
        ['S3', MAIN_CARD],
      ],
      () => answering([branchOn('A', 'B', 'feat/x')]),
    );
    expect(await same.check(ASKER, 'a', 'b', 'feat/x')).toBe(true);
    expect(same.scan).toHaveBeenCalledWith(['/tmp/U2/session_y'], expect.any(Number), expect.any(Function));
    const other = elsewhere([['S2', nodeCard('c2')]], () => answering([branchOn('a', 'b', 'feat/y')]));
    expect(await other.check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
  });

  it('an offline node card on another repo, or with no record, does not stop a main card’s new PR from becoming current', async () => {
    const { check } = elsewhere(
      [
        ['S2', nodeCard('c2', 'node_b', 'other/repo')],
        ['S3', nodeCard('c3')],
      ],
      () => answering([], { online: false }),
      { c2: [{ repo: 'other/repo', branch: 'feat/x' }] },
    );
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
    const main = mainReconcile(check);
    await main.run();
    expect(main.noted).toEqual([[ASKER, 'always', ['https://github.com/a/b/pull/12']]]);
  });

  it('a node that cannot answer: the last known facts decide — the branch recorded, else the card’s own repository', async () => {
    const card = [['S2', nodeCard('c2')]] as Array<[string, Record<string, unknown>]>;
    expect(
      await elsewhere(card, failing, { c2: [{ repo: 'a/b', branch: 'feat/x' }] }).check(ASKER, 'a', 'b', 'feat/x'),
    ).toBe(true);
    expect(
      await elsewhere(card, failing, { c2: [{ repo: 'a/b', branch: 'feat/y' }] }).check(ASKER, 'a', 'b', 'feat/x'),
    ).toBe(false);
    // No record of its checkouts: its placement's repository is the one it works in — its branch cannot be ruled out.
    const placed = [['S2', nodeCard('c2', 'node_b', 'A/B')]] as Array<[string, Record<string, unknown>]>;
    expect(await elsewhere(placed, failing).check(ASKER, 'a', 'b', 'feat/x')).toBe(true);
    // Nothing known at all: not shared.
    expect(await elsewhere(card, failing).check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
  });

  it('a node too slow to answer is judged by the last known facts too', async () => {
    const slow = (): Reader => ({ ...failing(), workBranches: () => new Promise(() => undefined) });
    const { check } = elsewhere([['S2', nodeCard('c2')]], slow, { c2: [{ repo: 'a/b', branch: 'feat/z' }] });
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
  });

  it('an incomplete scan with the branch only in the last known facts: shared', async () => {
    const { check } = elsewhere([['S2', nodeCard('c2')]], () => answering([], { complete: false }), {
      c2: [{ repo: 'a/b', branch: 'feat/x' }],
    });
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(true);
  });

  it('a card that cannot be asked at all (its node deleted, another owner’s): skipped, not shared', async () => {
    const { check } = elsewhere([['S2', nodeCard('c2')]], () => {
      throw new Error('the card cannot be read through its node');
    });
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
  });

  it('nine cards on one node: asked one at a time (never more than the node holds), every one answered', async () => {
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const readerOf = (card: Card): Reader => ({
      ...answering([]),
      workBranches: async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        asked.push(card.conversationId);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { checkouts: card.conversationId === 'c9' ? [branchOn('a', 'b', 'feat/x')] : [], complete: true };
      },
    });
    const others = Array.from(
      { length: 9 },
      (_, i) => [`S${i + 2}`, nodeCard(`c${i + 1}`)] as [string, Record<string, unknown>],
    );
    const { check } = elsewhere(others, readerOf);
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(true);
    expect(most).toBe(1);
    expect(asked).toHaveLength(9);
  });

  it('no node reads on this host (a switch off): node cards are not asked and not scanned here', async () => {
    const { check, scan } = elsewhere([['S2', nodeCard('c2')]], () => undefined);
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
    expect(scan).toHaveBeenCalledWith([], expect.any(Number), expect.any(Function));
  });

  it('the asking card itself is never counted', async () => {
    const reader = answering([branchOn('a', 'b', 'feat/x')]);
    const { check } = elsewhere([[ASKER, nodeCard('c1')]], () => reader);
    expect(await check(ASKER, 'a', 'b', 'feat/x')).toBe(false);
    expect(reader.workBranches).not.toHaveBeenCalled();
  });
});
