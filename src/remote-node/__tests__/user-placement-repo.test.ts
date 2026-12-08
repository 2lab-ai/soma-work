/**
 * #1646 (epic #1524, M1 A42) — a card its owner placed on their own node (`node default`, 내 맥에서 실행) carries the
 * card's repository the way a main-host card knows it: the one repository its channel is mapped to, held to the rule
 * `agent place` holds its repository to (an `owner/repo` the git credential ledger serves). The node's git helper then
 * gets a token for that repository; with none known the card still runs, and the push refusal names why and the way out.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNodeRunPlanner,
  nodeFolderName,
  type UserNode,
  type UserNodeDirectory,
} from '../../remote-node-placement';
import type { NodePlacement } from '../../types';
import { GitCredentialRefusedError, GitCredentials, type GitTokenAuthority } from '../git-credentials';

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

function plannerWith(channelRepos?: (channelId: string) => readonly string[] | undefined) {
  return createNodeRunPlanner({
    directory: () => directory,
    defaults: { get: () => undefined, set: () => undefined },
    notify: () => undefined,
    save: () => undefined,
    ...(channelRepos ? { channelRepos } : {}),
  });
}

function placed(channelRepos?: (channelId: string) => readonly string[] | undefined): NodePlacement | undefined {
  const session: { ownerId: string; channelId: string; nodePlacement?: NodePlacement } = {
    ownerId: OWNER,
    channelId: 'C1646',
  };
  expect(plannerWith(channelRepos).placeNewCard(session, SESSION_KEY, MINE.id)).toBe(true);
  return session.nodePlacement;
}

describe('#1646 — a user placement carries the card’s repository', () => {
  it('the channel mapped to one repository: the placement names it (as `agent place <node> owner/repo` would)', () => {
    const asked: string[] = [];
    const placement = placed((channelId) => {
      asked.push(channelId);
      return ['2lab-ai/soma-work'];
    });
    expect(asked).toEqual(['C1646']);
    expect(placement).toEqual({
      nodeId: MINE.id,
      workDir: `/Users/owner/soma-work/${nodeFolderName(SESSION_KEY)}`,
      repo: '2lab-ai/soma-work',
      placedBy: OWNER,
    });
  });

  it.each([
    ['a channel mapped to no repository', []],
    ['a channel mapped to two repositories (which one is the card’s is not guessed)', ['a/one', 'a/two']],
    ['a channel the registry does not know', undefined],
    ['a mapped name the ledger cannot serve', ['not a repo']],
    ['a mapped name with a path in it', ['owner/repo/tree']],
  ])('%s: placed all the same, with no repository', (_label, repos) => {
    const placement = placed(() => repos as readonly string[] | undefined);
    expect(placement).toEqual({
      nodeId: MINE.id,
      workDir: `/Users/owner/soma-work/${nodeFolderName(SESSION_KEY)}`,
      placedBy: OWNER,
    });
  });

  it('a channel registry that cannot answer never stops the placement', () => {
    const placement = placed(() => {
      throw new Error('registry down');
    });
    expect(placement?.repo).toBeUndefined();
    expect(placement?.nodeId).toBe(MINE.id);
  });

  it('with no channel lookup wired (the switches’ golden path) the placement is as before', () => {
    expect(placed()).toEqual({
      nodeId: MINE.id,
      workDir: `/Users/owner/soma-work/${nodeFolderName(SESSION_KEY)}`,
      placedBy: OWNER,
    });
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

  it('serves the repository the placement carries (node-turns passes `placement.repo`)', async () => {
    const placement = placed(() => ['2lab-ai/soma-work']);
    const answer = await ledger().issue({ ...binding, repo: placement?.repo }, REQUEST);
    expect(answer.password).toBe('ghs_user_placed_card_0123456789');
    expect(authority.mint).toHaveBeenCalledWith({ owner: '2lab-ai', name: 'soma-work' }, expect.anything());
  });

  it('no repository known: a refusal that names the reason and the way out, and GitHub is asked for nothing', async () => {
    const placement = placed(() => []);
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
});
