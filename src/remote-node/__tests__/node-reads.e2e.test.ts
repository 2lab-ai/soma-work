/**
 * RN-7 (#1538, V7.1 without the CLI) — a node card's folder read from its node end to end: the real routes and hub, the
 * node agent registered and online (`startAgent`), no turn at all. The main side's reader (`services.nodeCardReads()`,
 * both switches on) asks over the control connection; the node answers from its own disk with the shared checkout
 * reader. Proves the known diff, branch, work branch, head commit and file bytes — and the refusals: a path out of the
 * card's folder (refused here, the node never asked), a link in the folder to another card's file and a hard link to a
 * file outside the root (refused by the node, nothing of them in the reason), another owner's card (refused here), and
 * an offline node ("노드 오프라인", and the collect writes nothing). The pinned CLI's run of the same is
 * `node-changes.real-cli.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type RunningAgent, startAgent } from '@soma/soma-agent/agent';
import { createCliCache } from '@soma/soma-agent/cli-cache';
import type { NodeCredentials } from '@soma/soma-agent/credentials';
import { agentPaths } from '@soma/soma-agent/paths';
import { registerNode } from '@soma/soma-agent/register';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeOfflineError, NodeReadRefusedError } from '../../agent-runtime/node-placement';
import { createCodeChangesService } from '../../code-changes/service';
import { CodeChangesStore } from '../../code-changes/store';
import { type RoutesServer, startRoutesServer } from '../__fixtures__/routes-server';
import { type NodeCardReads, nodeCardCollect } from '../node-reads';

const OWNER = 'U0NODEOWNR7';
const SECRET = 'another card’s secret 1538';
const OUTSIDE = 'outside the work root 1538';

let root: string;
let main: RoutesServer;
let agent: RunningAgent;
let credentials: NodeCredentials;
let reads: NodeCardReads;
const agentLog: string[] = [];

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: GIT_ENV,
    stdio: 'pipe',
  })
    .toString()
    .trim();
}

async function waitFor(probe: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rn7-e2e-')));
  const nodeHome = path.join(root, 'node-home');
  fs.mkdirSync(nodeHome);
  main = await startRoutesServer({ dataDir: path.join(root, 'main-data'), dispatch: true });
  const paths = agentPaths(path.join(nodeHome, '.soma-agent'));
  const issued = main.services.tokens.issue(OWNER);
  if (!issued.ok) throw new Error('rate limited');
  credentials = await registerNode({ url: main.url, token: issued.token, paths, userHome: nodeHome, name: 'rn7-e2e' });
  agent = startAgent({
    paths,
    credentials,
    cliCache: createCliCache({ dir: paths.cliCache }),
    cliEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: nodeHome },
    log: (line) => agentLog.push(line),
  });
  await waitFor(() => main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node online');
  const loaded = await main.services.nodeCardReads();
  if (!loaded) throw new Error('both switches are on, yet the services have no node card reads');
  reads = loaded;
}, 120_000);

afterAll(async () => {
  await agent?.stop();
  await main?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

// RN-9 (#1540) × RN-7 — merge condition of PR #1637: a card working in a chosen checkout has its 변경점 read there.
describe('a checkout card’s 변경점, read from its chosen checkout with the node’s own check (RN-9)', () => {
  it('the collect reads the checkout, not the card folder; a checkout the node’s check refuses is not read', async () => {
    const allowed = path.join(root, 'src');
    const repo = path.join(allowed, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'alpha\nbeta\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    git(repo, ['checkout', '-q', '-b', 'feat/rn9']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/checkout.git']);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'alpha\nBETA\n');
    fs.mkdirSync(path.join(repo, 'sub'));
    const head = git(repo, ['rev-parse', 'HEAD']);
    main.services.registry.addAllowedRoot(credentials.nodeId, OWNER, allowed);
    // The card's own folder holds a checkout too: it is not the one read.
    const workDir = path.join(credentials.workRoot, 'card-checkout');
    fs.mkdirSync(path.join(workDir, 'decoy'), { recursive: true });
    git(path.join(workDir, 'decoy'), ['init', '-q', '-b', 'main']);

    const session = {
      conversationId: 'conv-rn9',
      ownerId: OWNER,
      startedAt: Date.now() - 600_000,
      nodePlacement: { nodeId: credentials.nodeId, workDir, checkout: { root: allowed, path: repo } },
    };
    const reader = reads(session);
    expect(reader.folder).toBe(repo);
    expect(reader.answersReads()).toBe(true);
    const store = new CodeChangesStore(path.join(root, 'main-data', 'code-changes-rn9'));
    const sessions = new Map([['work:C1540:1.1', session]]);
    const service = createCodeChangesService({
      getSessionByKey: (key) => sessions.get(key),
      allSessions: () => sessions.entries(),
      persist: () => undefined,
      pushCard: () => undefined,
      store,
      collect: { fetchPullDetail: async () => undefined, fetchPullFiles: async () => undefined },
      scheduler: { delayMs: 0, minIntervalMs: 0 },
      nodeCard: (s) => nodeCardCollect(reads(s)),
    });
    expect(await service.refresh('conv-rn9', 60_000)).toBe(true);
    const doc = store.read('conv-rn9');
    expect(doc?.checkouts).toHaveLength(1);
    expect(doc?.checkouts[0]).toMatchObject({ repo: 'owner/checkout', branch: 'feat/rn9', head });
    expect(doc?.checkouts[0]?.uncommitted.files).toEqual([
      expect.objectContaining({ path: 'b.txt', status: 'modified', additions: 1, deletions: 1 }),
    ]);
    expect((await reader.readFile('b.txt')).toString()).toBe('alpha\nBETA\n');
    expect(await reader.findCheckouts()).toEqual([
      { dir: repo, owner: 'owner', name: 'checkout', branch: 'feat/rn9', sha: head },
    ]);
    expect((await reader.artifactBytes(path.join(repo, 'b.txt')))?.toString()).toBe('alpha\nBETA\n');

    // A checkout the node's own check refuses (not the top of its git checkout): refused with the fixed reason (review
    // C3 — the check's own words stay in the node's log), nothing read.
    const below = reads({
      ...session,
      nodePlacement: { ...session.nodePlacement, checkout: { root: allowed, path: path.join(repo, 'sub') } },
    });
    const refused = await below.listCheckoutDirs().catch((error: Error) => error);
    expect(refused).toBeInstanceOf(NodeReadRefusedError);
    expect((refused as Error).message).toBe('checkout refused by the node’s check');
    // The owner takes the root back: the card's checkout is not read at all.
    main.services.registry.removeAllowedRoot(credentials.nodeId, OWNER, allowed);
    expect(() => reads(session)).toThrow(NodeReadRefusedError);
  }, 120_000);
});

describe('a node card’s folder, read from its node with no turn (RN-7)', () => {
  it('the known diff, work branch, head commit and file bytes; the refusals; offline said and nothing written', async () => {
    const workDir = path.join(credentials.workRoot, 'card-1');
    const repo = path.join(workDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    git(repo, ['checkout', '-q', '-b', 'feat/rn7']);
    git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\nTWO\n');
    const head = git(repo, ['rev-parse', 'HEAD']);
    const other = path.join(credentials.workRoot, 'another-card');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'secret.txt'), SECRET);
    fs.writeFileSync(path.join(root, 'outside.txt'), OUTSIDE);

    const session = {
      conversationId: 'conv-rn7',
      ownerId: OWNER,
      startedAt: Date.now() - 600_000,
      nodePlacement: { nodeId: credentials.nodeId, workDir },
    };
    const reader = reads(session);
    expect(reader.online()).toBe(true);
    const store = new CodeChangesStore(path.join(root, 'main-data', 'code-changes'));
    const sessions = new Map([['work:C1538:1.1', session]]);
    const service = createCodeChangesService({
      getSessionByKey: (key) => sessions.get(key),
      allSessions: () => sessions.entries(),
      persist: () => undefined,
      pushCard: () => undefined,
      store,
      collect: { fetchPullDetail: async () => undefined, fetchPullFiles: async () => undefined },
      scheduler: { delayMs: 0, minIntervalMs: 0 },
      nodeCard: (s) => nodeCardCollect(reads(s)),
    });
    expect(await service.refresh('conv-rn7', 60_000)).toBe(true);
    const doc = store.read('conv-rn7');
    expect(doc?.checkouts).toHaveLength(1);
    const checkout = doc?.checkouts[0];
    expect(checkout).toMatchObject({ repo: 'owner/repo', dir: 'repo', branch: 'feat/rn7', head });
    expect(checkout?.uncommitted.files).toEqual([
      expect.objectContaining({ path: 'a.txt', status: 'modified', additions: 1, deletions: 1 }),
    ]);
    expect(checkout?.uncommitted.files[0].patch).toContain('-two');
    expect(checkout?.uncommitted.files[0].patch).toContain('+TWO');
    expect(await reader.findCheckouts()).toEqual([
      { dir: path.posix.join(workDir, 'repo'), owner: 'owner', name: 'repo', branch: 'feat/rn7', sha: head },
    ]);
    expect(await reader.containsCommit(path.posix.join(workDir, 'repo'), head)).toBe(true);
    expect((await reader.readFile('repo/a.txt')).toString()).toBe('one\nTWO\n');

    // Out of the card's folder: refused here, before the node is asked.
    await expect(reader.readFile('../another-card/secret.txt')).rejects.toThrow(NodeReadRefusedError);
    await expect(reader.containsCommit(path.posix.join(other, 'x'), head)).rejects.toThrow(NodeReadRefusedError);
    // A link to another card's file, a hard link to a file outside the root: the node refuses them, and says nothing of
    // what they hold.
    fs.symlinkSync(path.join(other, 'secret.txt'), path.join(workDir, 'leak.txt'));
    fs.linkSync(path.join(root, 'outside.txt'), path.join(workDir, 'hard.txt'));
    for (const p of ['leak.txt', 'hard.txt']) {
      const refused = await reader.readFile(p).catch((error: Error) => error);
      expect(refused, p).toBeInstanceOf(NodeReadRefusedError);
      expect(String((refused as Error).message)).not.toContain(SECRET);
      expect(String((refused as Error).message)).not.toContain(OUTSIDE);
    }
    // Its artifacts: a file of the folder by its node path, never anything out of it.
    expect((await reader.artifactBytes(path.posix.join(workDir, 'repo', 'a.txt')))?.toString()).toBe('one\nTWO\n');
    expect(await reader.artifactBytes(path.posix.join(other, 'secret.txt'))).toBeNull();
    // Another owner's card on this person's node: refused before anything is asked.
    expect(() => reads({ ...session, ownerId: 'U0SOMEONE01' })).toThrow(NodeReadRefusedError);

    // Offline: said as such, and the collect writes nothing (the last read stands).
    await agent.stop();
    await waitFor(() => !main.services.hub.isOnline(credentials.nodeId), 30_000, 'the node offline');
    expect(reader.online()).toBe(false);
    const offline = await reader.readFile('repo/a.txt').catch((error: Error) => error);
    expect(offline).toBeInstanceOf(NodeOfflineError);
    expect((offline as Error).message).toBe('노드 오프라인');
    expect(await service.refresh('conv-rn7', 1_000)).toBe('node-offline');
    expect(store.read('conv-rn7')?.updatedAt).toBe(doc?.updatedAt);
  }, 120_000);
});
