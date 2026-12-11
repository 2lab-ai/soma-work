/**
 * #1646 (epic #1524, M1 A42) — a card its owner placed on their own node (`node default`, 내 맥에서 실행) carries the
 * card's repository the way a main-host card knows it: the one repository its channel is mapped to, held to the rule
 * `agent place` holds its repository to (an `owner/repo` the git credential ledger serves). The node's git helper then
 * gets a token for that repository; with none known the card still runs, and the push refusal names why and the way out.
 *
 * Review round 1 of #1648 — M4: a channel registry that cannot say yet (not loaded at boot, the channel not scanned) is
 * not "no repository": the card is placed with its repository pending and bound once at its first node turn. D1: every
 * binding is written to the remote-node audit ledger first (who, channel, repository, node, card) — one that cannot be
 * recorded is not made.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindPendingPlacementRepo,
  createNodeRunPlanner,
  nodeFolderName,
  type PlacementRepoBinding,
  type PlacementRepoSource,
  type UserNode,
  type UserNodeDirectory,
} from '../../remote-node-placement';
import type { NodePlacement } from '../../types';
import { appendRemoteNodeAudit, REMOTE_NODE_AUDIT_FILE } from '../audit';
import {
  GitCredentialRefusedError,
  GitCredentials,
  type GitTokenAuthority,
  REPOSITORY_PENDING_REASON,
} from '../git-credentials';

const OWNER = 'U0OWNER1646';
const MINE: UserNode = { id: 'node_mine', owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' };
const SESSION_KEY = 'C1646:10.0';
const REQUEST = { protocol: 'https', host: 'github.com', path: '2lab-ai/soma-work.git' };

const directory: UserNodeDirectory = {
  get: (id) => (id === MINE.id ? MINE : undefined),
  ownedBy: (user) => (user === OWNER ? [MINE] : []),
  isOnline: (id) => id === MINE.id,
  setSandbox: () => MINE,
};

let recorded: PlacementRepoBinding[];
let recordOk: boolean;

function sourceOf(channelRepos: PlacementRepoSource['channelRepos']): PlacementRepoSource {
  return {
    channelRepos,
    record: (binding) => {
      if (recordOk) recorded.push(binding);
      return recordOk;
    },
  };
}

function plannerWith(channelRepos?: PlacementRepoSource['channelRepos']) {
  return createNodeRunPlanner({
    directory: () => directory,
    defaults: { get: () => undefined, set: () => undefined },
    notify: () => undefined,
    save: () => undefined,
    ...(channelRepos ? { repoSource: sourceOf(channelRepos) } : {}),
  });
}

type Card = { ownerId: string; channelId: string; nodePlacement?: NodePlacement };

function placedCard(channelRepos?: PlacementRepoSource['channelRepos']): Card {
  const session: Card = { ownerId: OWNER, channelId: 'C1646' };
  expect(plannerWith(channelRepos).placeNewCard(session, SESSION_KEY, MINE.id)).toBe(true);
  return session;
}

function placed(channelRepos?: PlacementRepoSource['channelRepos']): NodePlacement | undefined {
  return placedCard(channelRepos).nodePlacement;
}

const BASE = { nodeId: MINE.id, workDir: `/Users/owner/soma-work/${nodeFolderName(SESSION_KEY)}`, placedBy: OWNER };
/** A save that writes (the sessions' `saveSessionsOrThrow` when it does not throw). */
const saved = () => undefined;

beforeEach(() => {
  recorded = [];
  recordOk = true;
});

describe('#1646 — a user placement carries the card’s repository', () => {
  it('the channel mapped to one repository: placed pending, then bound at the first node turn — recorded first, saved, then used', () => {
    const asked: string[] = [];
    const lookup = (channelId: string) => {
      asked.push(channelId);
      return ['2lab-ai/soma-work'];
    };
    const card = placedCard(lookup);
    // Review round 3 of #1648 (Y2) — not read at placement: the one binder saves (throwing) before the binding is used.
    expect(asked).toEqual([]);
    expect(card.nodePlacement).toEqual({ ...BASE, repoPending: true });
    expect(recorded).toEqual([]);
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, sourceOf(lookup))).toBe(true);
    expect(asked).toEqual(['C1646']);
    expect(card.nodePlacement).toEqual({ ...BASE, repo: '2lab-ai/soma-work' });
    // D1 — the binding is in the remote-node audit ledger: who, the channel, the repository, the node, the card.
    expect(recorded).toEqual([
      { actor: OWNER, channel: 'C1646', repo: '2lab-ai/soma-work', nodeId: MINE.id, session: SESSION_KEY },
    ]);
  });

  it.each([
    ['a channel mapped to no repository', []],
    ['a channel mapped to two repositories (which one is the card’s is not guessed)', ['a/one', 'a/two']],
    ['a mapped name the ledger cannot serve', ['not a repo']],
    ['a mapped name with a path in it', ['owner/repo/tree']],
  ])('%s: placed all the same, bound to no repository at the first node turn', (_label, repos) => {
    const lookup = () => repos as readonly string[];
    const card = placedCard(lookup);
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, sourceOf(lookup))).toBe(true);
    expect(card.nodePlacement).toEqual(BASE);
    expect(recorded).toEqual([]);
  });

  it('bound at the first node turn: a later change of the channel’s mapping moves nothing', () => {
    let repos: readonly string[] = ['owner/one'];
    const card = placedCard(() => repos);
    expect(
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        saved,
        sourceOf(() => repos),
      ),
    ).toBe(true);
    expect(card.nodePlacement?.repo).toBe('owner/one');
    repos = ['owner/two'];
    expect(
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        saved,
        sourceOf(() => repos),
      ),
    ).toBe(false);
    expect(card.nodePlacement).toEqual({ ...BASE, repo: 'owner/one' });
    expect(recorded.map((r) => r.repo)).toEqual(['owner/one']);
  });

  it('with no repository source wired (the switches’ golden path) the placement is as before', () => {
    expect(placed()).toEqual(BASE);
  });

  it('a binding the audit ledger cannot record is not made: the repository stays pending', () => {
    const card = placedCard(() => ['2lab-ai/soma-work']);
    recordOk = false;
    expect(
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        saved,
        sourceOf(() => ['2lab-ai/soma-work']),
      ),
    ).toBe(false);
    expect(card.nodePlacement).toEqual({ ...BASE, repoPending: true });
  });

  it('review round 3 (Y2) — a repository known at placement is used only once saved: the first node turn’s failed save leaves that turn without it', () => {
    const source = sourceOf(() => ['2lab-ai/soma-work']);
    const card = placedCard(() => ['2lab-ai/soma-work']);
    // Nothing the turn could mint a token for before a save took the binding.
    expect(card.nodePlacement?.repo).toBeUndefined();
    const failed = new Error('sessions.json not written');
    expect(() =>
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        () => {
          throw failed;
        },
        source,
      ),
    ).toThrow(failed);
    expect(card.nodePlacement).toEqual({ ...BASE, repoPending: true });
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, source)).toBe(true);
    expect(card.nodePlacement).toEqual({ ...BASE, repo: '2lab-ai/soma-work' });
  });
});

describe('review round 1 of #1648 (M4) — a channel registry that cannot say yet', () => {
  it.each([
    ['the channel is not in the registry yet (not loaded, not scanned)', () => undefined],
    [
      'the registry throws',
      () => {
        throw new Error('registry down');
      },
    ],
  ])('%s: placed with the repository pending, nothing recorded', (_label, lookup) => {
    expect(placed(lookup as PlacementRepoSource['channelRepos'])).toEqual({ ...BASE, repoPending: true });
    expect(recorded).toEqual([]);
  });

  it('placed before the scan, bound at the first node turn — once: a later lookup never moves it', () => {
    let repos: readonly string[] | undefined;
    const source = sourceOf(() => repos);
    const card: Card = { ownerId: OWNER, channelId: 'C1646' };
    const planner = createNodeRunPlanner({
      directory: () => directory,
      defaults: { get: () => undefined, set: () => undefined },
      notify: () => undefined,
      save: () => undefined,
      repoSource: source,
    });
    expect(planner.placeNewCard(card, SESSION_KEY, MINE.id)).toBe(true);
    expect(card.nodePlacement).toEqual({ ...BASE, repoPending: true });
    // The registry is read now (the boot's scan ran): the first node turn binds it.
    repos = ['2lab-ai/soma-work'];
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, source)).toBe(true);
    expect(card.nodePlacement).toEqual({ ...BASE, repo: '2lab-ai/soma-work' });
    expect(recorded).toEqual([
      { actor: OWNER, channel: 'C1646', repo: '2lab-ai/soma-work', nodeId: MINE.id, session: SESSION_KEY },
    ]);
    // Bound: the channel's topic names another repository later — nothing moves, nothing is read.
    repos = ['evil/other'];
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, source)).toBe(false);
    expect(card.nodePlacement?.repo).toBe('2lab-ai/soma-work');
    expect(recorded).toHaveLength(1);
  });

  it('still unknown at the first node turn: bound to no repository (once) — the push refusal names why', () => {
    const source = sourceOf(() => undefined);
    const card = placedCard(() => undefined);
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, source)).toBe(true);
    expect(card.nodePlacement).toEqual(BASE);
    expect(
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        saved,
        sourceOf(() => ['2lab-ai/soma-work']),
      ),
    ).toBe(false);
    expect(card.nodePlacement).toEqual(BASE);
  });

  it('a first-turn binding the ledger cannot record stays pending for the next turn', () => {
    const card = placedCard(() => undefined);
    recordOk = false;
    expect(
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        saved,
        sourceOf(() => ['2lab-ai/soma-work']),
      ),
    ).toBe(false);
    expect(card.nodePlacement).toEqual({ ...BASE, repoPending: true });
    recordOk = true;
    expect(
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        saved,
        sourceOf(() => ['2lab-ai/soma-work']),
      ),
    ).toBe(true);
    expect(card.nodePlacement).toEqual({ ...BASE, repo: '2lab-ai/soma-work' });
  });

  it('review round 2 (X3) — a first-turn binding is used only once saved: a failed save puts it back to pending, the next turn binds it again', () => {
    const card = placedCard(() => undefined);
    const source = sourceOf(() => ['2lab-ai/soma-work']);
    const seenAtSave: Array<NodePlacement | undefined> = [];
    const failed = new Error('sessions.json not written');
    expect(() =>
      bindPendingPlacementRepo(
        card,
        SESSION_KEY,
        () => {
          seenAtSave.push(card.nodePlacement);
          throw failed;
        },
        source,
      ),
    ).toThrow(failed);
    // What was saved is the binding; the save failed, so the card is pending again: this turn has no repository.
    expect(seenAtSave).toEqual([{ ...BASE, repo: '2lab-ai/soma-work' }]);
    expect(card.nodePlacement).toEqual({ ...BASE, repoPending: true });
    // The next turn: looked up, recorded and saved again — bound.
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, source)).toBe(true);
    expect(card.nodePlacement).toEqual({ ...BASE, repo: '2lab-ai/soma-work' });
    expect(recorded).toHaveLength(2);
  });

  it('a card with nothing pending (bound, or placed before this change, or by `agent place`) is left alone', () => {
    const source = sourceOf(() => ['2lab-ai/soma-work']);
    const card: Card = { ownerId: OWNER, channelId: 'C1646', nodePlacement: BASE };
    expect(bindPendingPlacementRepo(card, SESSION_KEY, saved, source)).toBe(false);
    expect(card.nodePlacement).toEqual(BASE);
    expect(bindPendingPlacementRepo({ ownerId: OWNER, channelId: 'C1646' }, SESSION_KEY, saved, source)).toBe(false);
    expect(recorded).toEqual([]);
  });
});

describe('#1646 — the git credential ledger and a user-placed card', () => {
  let dataDir: string;
  let authority: GitTokenAuthority & { mint: ReturnType<typeof vi.fn> };
  const binding = { nodeId: MINE.id, sessionKey: SESSION_KEY, turnId: 'turn-1' };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-creds-1646-'));
    authority = {
      mint: vi.fn(async () => ({ token: 'ghs_user_placed_card_0123456789', expiresAt: Date.now() + 3_600_000 })),
      revoke: vi.fn(async () => undefined),
    };
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const ledger = () => new GitCredentials({ dataDir, authority, isTurnLive: () => true });

  /** Placed, then bound at its first node turn (saved): the placement the turn's port reads. */
  function boundAtFirstTurn(channelRepos: PlacementRepoSource['channelRepos']): NodePlacement | undefined {
    const card = placedCard(channelRepos);
    bindPendingPlacementRepo(card, SESSION_KEY, saved, sourceOf(channelRepos));
    return card.nodePlacement;
  }

  it('serves the repository the placement carries (node-turns passes `placement.repo`)', async () => {
    const placement = boundAtFirstTurn(() => ['2lab-ai/soma-work']);
    const answer = await ledger().issue({ ...binding, repo: placement?.repo }, REQUEST);
    expect(answer.password).toBe('ghs_user_placed_card_0123456789');
    expect(authority.mint).toHaveBeenCalledWith({ owner: '2lab-ai', name: 'soma-work' }, expect.anything());
  });

  it('no repository known: a refusal that names the reason and the way out, and GitHub is asked for nothing', async () => {
    const placement = boundAtFirstTurn(() => []);
    const refusal = await ledger()
      .issue({ ...binding, repo: placement?.repo }, REQUEST)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(GitCredentialRefusedError);
    const message = (refusal as Error).message;
    // The reason: the card has no repository — its channel names none, or more than one.
    expect(message).toMatch(/no repository/);
    expect(message).toMatch(/channel/);
    // The way out: map the channel to one owner/repo and start a new card, or an admin's `agent place`.
    expect(message).toMatch(/owner\/repo/);
    expect(message).toMatch(/new card/);
    expect(message).toMatch(/agent place/);
    expect(authority.mint).not.toHaveBeenCalled();
  });

  it('review round 2 (X3) — a repository still pending at the turn: the refusal says it is not bound yet and the next turn binds it', async () => {
    const placement = placed(() => undefined);
    expect(placement?.repoPending).toBe(true);
    const refusal = await ledger()
      .issue({ ...binding, repo: placement?.repo, repoPending: placement?.repoPending === true }, REQUEST)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(GitCredentialRefusedError);
    expect((refusal as Error).message).toBe(REPOSITORY_PENDING_REASON);
    expect(REPOSITORY_PENDING_REASON).toMatch(/not bound yet/);
    expect(REPOSITORY_PENDING_REASON).toMatch(/next turn/);
    expect(authority.mint).not.toHaveBeenCalled();
  });
});

describe('review round 1 of #1648 (D1) — the audit ledger keeps a repository binding', () => {
  it('`card.repo`: who, the channel, the repository, the node and the card — one line', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-1646-'));
    try {
      appendRemoteNodeAudit(
        {
          action: 'card.repo',
          actor: OWNER,
          channel: 'C1646',
          repo: '2lab-ai/soma-work',
          nodeId: MINE.id,
          session: SESSION_KEY,
        },
        dataDir,
        new Date('2026-12-08T00:00:00.000Z'),
      );
      const lines = fs.readFileSync(path.join(dataDir, REMOTE_NODE_AUDIT_FILE), 'utf8').trim().split('\n');
      expect(lines.map((l) => JSON.parse(l))).toEqual([
        {
          at: '2026-12-08T00:00:00.000Z',
          action: 'card.repo',
          actor: OWNER,
          nodeId: MINE.id,
          session: SESSION_KEY,
          channel: 'C1646',
          repo: '2lab-ai/soma-work',
        },
      ]);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
