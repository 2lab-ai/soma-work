/**
 * RN-7 (#1538, V7.1) — a node card's code changes are collected the way a main card's are, with its node reading the
 * checkouts: the same collector, the same document (the same 변경점 tab and summary), the card's folder on the node as
 * its one root. An offline node collects nothing — the last stored document stands, and a refresh says "노드 오프라인";
 * a read that fails part-way writes nothing (never a document missing the checkouts it could not read).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeOfflineError } from '../../agent-runtime/node-placement';
import type { CheckoutInput, CheckoutRead } from '../checkout-changes';
import { createCodeChangesService, type NodeCardCollect, type SessionLike } from '../service';
import { CodeChangesStore } from '../store';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const FOLDER = '/Users/o/soma-work/card-1';
const READ: CheckoutRead = {
  id: '0123456789',
  repo: 'owner/repo',
  dir: 'repo',
  branch: 'feat/x',
  uncommitted: {
    files: [
      { path: 'a.txt', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n' },
    ],
    additions: 1,
    deletions: 1,
  },
  committed: { files: [], additions: 0, deletions: 0, commits: [] },
};

function nodeCollect(overrides: Partial<NodeCardCollect> = {}) {
  const inputs: CheckoutInput[] = [];
  const collect: NodeCardCollect = {
    folder: FOLDER,
    online: () => true,
    listCheckoutDirs: vi.fn(async () => ({ dirs: [`${FOLDER}/repo`] })),
    checkoutChanges: vi.fn(async (input: CheckoutInput) => {
      inputs.push(input);
      return READ;
    }),
    ...overrides,
  };
  return { collect, inputs };
}

function setup(
  session: SessionLike,
  nodeCard?: (s: SessionLike) => NodeCardCollect | undefined,
  github: { fetchPullDetail?: (owner: string, repo: string, n: number) => Promise<undefined> } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-svc-node-'));
  roots.push(dir);
  const sessions = new Map<string, SessionLike>([['k1', session]]);
  const persist = vi.fn();
  const pushCard = vi.fn();
  const localList = vi.fn(async () => ({ dirs: [] as string[] }));
  const svc = createCodeChangesService({
    getSessionByKey: (k) => sessions.get(k),
    allSessions: () => sessions.entries(),
    persist,
    pushCard,
    store: new CodeChangesStore(dir),
    collect: {
      listCheckoutDirs: localList,
      fetchPullDetail: github.fetchPullDetail ?? (async () => undefined),
      fetchPullFiles: async () => undefined,
      now: () => 7,
    },
    scheduler: { delayMs: 0, minIntervalMs: 0 },
    ...(nodeCard ? { nodeCard } : {}),
  });
  return { svc, persist, pushCard, localList, store: new CodeChangesStore(dir) };
}

const nodeSession = (): SessionLike => ({
  conversationId: 'conv1',
  ownerId: 'U1',
  startedAt: 5,
  sessionWorkingDir: FOLDER,
  nodePlacement: { nodeId: 'node_a', workDir: FOLDER },
});

describe('a node card’s code changes (RN-7)', () => {
  it('are collected through its node: the card folder the one root, the same document and summary', async () => {
    const session = nodeSession();
    const node = nodeCollect();
    const t = setup(session, () => node.collect);
    t.svc.snapshot({ sessionKey: 'k1', workingDirectory: FOLDER });
    await t.svc.scheduler.idle();
    expect(node.collect.listCheckoutDirs).toHaveBeenCalledWith([FOLDER], expect.any(Number));
    expect(node.inputs[0]).toMatchObject({ dir: `${FOLDER}/repo`, sessionRoot: FOLDER, roots: [FOLDER] });
    // Nothing of this host is read for it.
    expect(t.localList).not.toHaveBeenCalled();
    const doc = t.store.read('conv1');
    expect(doc?.checkouts).toEqual([READ]);
    expect(session.codeChanges?.layers.uncommitted).toMatchObject({ files: 1, additions: 1, deletions: 1 });
    expect(t.persist).toHaveBeenCalledWith('k1');
    expect(t.pushCard).toHaveBeenCalledWith('k1');
  });

  it('an offline node: nothing collected, the stored document stands; a refresh says node-offline', async () => {
    const session = nodeSession();
    const node = nodeCollect({ online: () => false });
    const t = setup(session, () => node.collect);
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(node.collect.listCheckoutDirs).not.toHaveBeenCalled();
    expect(t.persist).not.toHaveBeenCalled();
    expect(await t.svc.refresh('conv1', 10)).toBe('node-offline');
  });

  it('a read that fails part-way (the node went offline): nothing is written', async () => {
    const session = nodeSession();
    const node = nodeCollect({
      checkoutChanges: vi.fn(async () => {
        throw new NodeOfflineError();
      }),
    });
    const t = setup(session, () => node.collect);
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(t.store.read('conv1')).toBeUndefined();
    expect(session.codeChanges).toBeUndefined();
    expect(t.persist).not.toHaveBeenCalled();
    // The tab says that the node is off, not that something broke.
    expect(t.svc.progress('conv1')).toMatchObject({ state: 'failed', reason: 'node-offline' });
  });

  it('review R1 of #1611 (F1): a node whose agent predates the reads — nothing asked, a refresh says node-unsupported', async () => {
    const session = nodeSession();
    const node = nodeCollect({ answersReads: () => false });
    const t = setup(session, () => node.collect);
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(node.collect.listCheckoutDirs).not.toHaveBeenCalled();
    expect(await t.svc.refresh('conv1', 10)).toBe('node-unsupported');
    expect(t.store.read('conv1')).toBeUndefined();
  });

  it('review R2 of #1611 (G2): PR details and files are fetched only for the placement’s repository', async () => {
    const asked: string[] = [];
    const session: SessionLike = {
      ...nodeSession(),
      nodePlacement: { nodeId: 'node_a', workDir: FOLDER, repo: 'Owner/Repo' },
      links: { pr: { url: 'https://github.com/owner/repo/pull/7' } },
      linkHistory: { prs: [{ url: 'https://github.com/someone/private-repo/pull/3' }] },
    };
    const node = nodeCollect();
    const t = setup(session, () => node.collect, {
      fetchPullDetail: async (owner: string, repo: string, n: number) => {
        asked.push(`${owner}/${repo}#${n}`);
        return undefined;
      },
    });
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(asked).toEqual(['owner/repo#7']);
    // Review R3 of #1611 (H1): a placement with no repository (a user's own, RN-3) — every PR link looked up, as before.
    asked.length = 0;
    const bare: SessionLike = {
      ...session,
      conversationId: 'conv2',
      nodePlacement: { nodeId: 'node_a', workDir: FOLDER },
    };
    const t2 = setup(bare, () => node.collect, {
      fetchPullDetail: async (owner: string, repo: string, n: number) => {
        asked.push(`${owner}/${repo}#${n}`);
        return undefined;
      },
    });
    t2.svc.snapshot({ sessionKey: 'k1' });
    await t2.svc.scheduler.idle();
    expect(asked.sort()).toEqual(['owner/repo#7', 'someone/private-repo#3']);
  });

  it('a refresh runs a live node card’s collect now', async () => {
    const session = nodeSession();
    const node = nodeCollect();
    const t = setup(session, () => node.collect);
    expect(await t.svc.refresh('conv1', 2_000)).toBe(true);
    expect(t.store.read('conv1')?.checkouts).toEqual([READ]);
  });

  it('without node reads (the dispatch switch off), a node card is still not collected — and nothing of this host read', async () => {
    const session = nodeSession();
    const t = setup(session, () => undefined);
    t.svc.snapshot({ sessionKey: 'k1' });
    await t.svc.scheduler.idle();
    expect(await t.svc.refresh('conv1', 10)).toBe(false);
    expect(t.localList).not.toHaveBeenCalled();
    expect(t.store.read('conv1')).toBeUndefined();
  });
});
