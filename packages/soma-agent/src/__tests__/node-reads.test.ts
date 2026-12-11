/**
 * RN-7 (#1538, R9 · R21, V7.1) — the node answers the main side's reads of a card's folder: its git checkouts (the
 * code-changes reader both sides share runs here, on this disk), the PR heads of its branches, and a file of it. The
 * card folder is named relative to the work root and must really be there — no link on the way, its real path below
 * the root; a path inside it never leaves it (no step up, no link anywhere on the way down). The answers are paged over
 * the control connection (`read` → `read-piece`, `read-next` …), held only as long as the main side reads them.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ControlFrame } from '@soma/remote-node/control-frames';
import { agentAtLeast, NODE_READS_AGENT_VERSION } from '@soma/remote-node/control-frames';
import { gitRunnersOf, runGit, runGitBytes } from '@soma/remote-node/git-runner';
import {
  decodeCheckoutDirsAnswer,
  decodeCheckoutReadAnswer,
  decodeCheckoutsAnswer,
  decodeContainsAnswer,
  MAX_NODE_READ_PIECE_BYTES,
  type NodeReadQuery,
} from '@soma/remote-node/node-reads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerNodeRead, createNodeReadServer, NodeReadRefusedError, resolveCardFolder } from '../node-reads';
import { SYSTEM_PATH, systemGit } from '../system-git';
import { AGENT_VERSION } from '../version';

let root: string;
let workRoot: string;
let card: string;
let repo: string;

const BASE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: BASE_ENV,
    stdio: 'pipe',
  })
    .toString()
    .trim();
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-reads-')));
  workRoot = path.join(root, 'soma-work');
  card = path.join(workRoot, 'card-1');
  repo = path.join(card, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['checkout', '-q', '-b', 'feat/x']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\nTWO\n');
  fs.mkdirSync(path.join(workRoot, 'card-2'));
  fs.writeFileSync(path.join(workRoot, 'card-2', 'secret.txt'), 'another card');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside the work root');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ask = (query: NodeReadQuery) => answerNodeRead(query, { workRoot });
/** Tests that run many git calls: a loaded host takes far longer than the 5 s default. */
const GIT_HEAVY_MS = 60_000;

describe('review R1 of #1611 (F1) — this agent says it answers reads', () => {
  it('its hello version is one the main side sends `read` to (an agent before it would end its connection on one)', () => {
    expect(agentAtLeast(AGENT_VERSION, NODE_READS_AGENT_VERSION)).toBe(true);
  });
});

describe('the card folder (R9)', () => {
  it('is the work root’s own folder by its real path', () => {
    expect(resolveCardFolder(workRoot, 'card-1')).toBe(card);
  });

  it('refuses a folder that is a link (to another card, out of the root), one that is missing, or the root above it', () => {
    fs.symlinkSync(path.join(workRoot, 'card-2'), path.join(workRoot, 'card-link'));
    fs.symlinkSync(root, path.join(workRoot, 'up-link'));
    fs.mkdirSync(path.join(workRoot, 'nest'));
    fs.symlinkSync(path.join(workRoot, 'card-2'), path.join(workRoot, 'nest', 'inner'));
    for (const folder of ['card-link', 'up-link', 'nest/inner', 'missing']) {
      expect(() => resolveCardFolder(workRoot, folder), folder).toThrow(NodeReadRefusedError);
    }
    // A work root that is itself a link is still the work root: the folder is below its real path.
    fs.symlinkSync(workRoot, path.join(root, 'root-link'));
    expect(resolveCardFolder(path.join(root, 'root-link'), 'card-1')).toBe(card);
  });
});

describe('the card’s code changes, read on the node with the shared reader (V7.1)', () => {
  it('lists the checkouts of the folder, relative to it', async () => {
    const answer = decodeCheckoutDirsAnswer(await ask({ kind: 'checkout-dirs', folder: 'card-1' }));
    expect(answer).toEqual({ dirs: ['repo'], complete: true });
  });

  it('reads a checkout: the known diff of the uncommitted change, the branch, the GitHub repository', async () => {
    const read = decodeCheckoutReadAnswer(await ask({ kind: 'checkout-read', folder: 'card-1', dir: 'repo' }));
    expect(read).toMatchObject({ repo: 'owner/repo', dir: 'repo', branch: 'feat/x' });
    expect(read?.uncommitted.files).toEqual([
      expect.objectContaining({
        path: 'a.txt',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: expect.stringContaining('-two\n+TWO'),
      }),
    ]);
    expect(read?.head).toBe(git(repo, ['rev-parse', 'HEAD']));
  });

  it('answers null for a folder that holds no checkout, and refuses one outside the card', async () => {
    fs.mkdirSync(path.join(card, 'plain'));
    expect(decodeCheckoutReadAnswer(await ask({ kind: 'checkout-read', folder: 'card-1', dir: 'plain' }))).toBeNull();
    // A link in the card to another card's checkout: never read through.
    fs.symlinkSync(path.join(workRoot, 'card-2'), path.join(card, 'theirs'));
    await expect(ask({ kind: 'checkout-read', folder: 'card-1', dir: 'theirs' })).rejects.toThrow(NodeReadRefusedError);
  });

  it('the PR heads of the card’s work branches (the reconcile), and whether a checkout holds a commit', async () => {
    const head = git(repo, ['rev-parse', 'HEAD']);
    expect(decodeCheckoutsAnswer(await ask({ kind: 'checkouts', folder: 'card-1' }))).toEqual({
      checkouts: [{ dir: 'repo', owner: 'owner', name: 'repo', branch: 'feat/x', sha: head }],
      complete: true,
    });
    expect(decodeContainsAnswer(await ask({ kind: 'contains', folder: 'card-1', dir: 'repo', sha: head }))).toBe(true);
    expect(
      decodeContainsAnswer(await ask({ kind: 'contains', folder: 'card-1', dir: 'repo', sha: 'b'.repeat(40) })),
    ).toBe(false);
  });

  it('a repository whose config runs a command is listed, not read — and the command never runs on the node', async () => {
    const marker = path.join(root, 'ran');
    git(repo, ['config', 'core.fsmonitor', `touch ${marker}`]);
    const read = decodeCheckoutReadAnswer(await ask({ kind: 'checkout-read', folder: 'card-1', dir: 'repo' }));
    expect(read?.uncommitted.skipped).toBe('repo-config-runs-commands');
    expect(read?.uncommitted.files).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('review R1 of #1611 (F2) — a git dir swapped after it was judged: what git said then is dropped', () => {
  function outsideRepo(): { dir: string; sha: string } {
    const dir = path.join(root, 'elsewhere');
    fs.mkdirSync(dir);
    git(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, 'x'), 'x');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'theirs']);
    git(dir, ['checkout', '-q', '-b', 'feat/theirs']);
    git(dir, ['remote', 'add', 'origin', 'https://github.com/other/theirs.git']);
    return { dir, sha: git(dir, ['rev-parse', 'HEAD']) };
  }
  /** The node's git, which swaps the card checkout's `.git` for a link to `target` just before the first `trigger` call. */
  function swappingGit(target: string, trigger: string) {
    let swapped = false;
    const swap = (args: string[]) => {
      if (swapped || !args.includes(trigger)) return;
      swapped = true;
      fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-moved'));
      fs.symlinkSync(target, path.join(repo, '.git'));
    };
    return {
      run: (dir: string, args: string[]) => {
        swap(args);
        return runGit(dir, args);
      },
      runBytes: (dir: string, args: string[]) => {
        swap(args);
        return runGitBytes(dir, args);
      },
    };
  }

  it(
    'the work-branch scan: the swapped checkout is not answered as the card’s',
    async () => {
      const theirs = outsideRepo();
      const nodeGit = swappingGit(path.join(theirs.dir, '.git'), 'symbolic-ref');
      const answer = decodeCheckoutsAnswer(
        await answerNodeRead({ kind: 'checkouts', folder: 'card-1' }, { workRoot, git: nodeGit }),
      );
      expect(answer.checkouts.map((c) => `${c.owner}/${c.name}#${c.branch}`)).not.toContain('other/theirs#feat/theirs');
      expect(answer.checkouts).toEqual([]);
    },
    GIT_HEAVY_MS,
  );

  it(
    'contains: a commit only the swapped-in repository holds is not the card’s',
    async () => {
      const theirs = outsideRepo();
      const nodeGit = swappingGit(path.join(theirs.dir, '.git'), 'merge-base');
      const query = { kind: 'contains', folder: 'card-1', dir: 'repo', sha: theirs.sha } as const;
      expect(decodeContainsAnswer(await answerNodeRead(query, { workRoot, git: nodeGit }))).toBe(false);
    },
    GIT_HEAVY_MS,
  );
});

describe('review R1 of #1611 (F3) — the node runs git from the system folders, never one on its agent’s PATH', () => {
  it(
    'a `git` planted first on the agent’s PATH is not run; the reads still answer',
    () => {
      const bin = path.join(root, 'planted-bin');
      fs.mkdirSync(bin);
      const marker = path.join(root, 'planted-git-ran');
      fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
      const repoRoot = path.join(__dirname, '..', '..', '..', '..');
      const script = [
        "const { answerNodeRead } = require('./packages/soma-agent/src/node-reads');",
        `answerNodeRead({ kind: 'checkouts', folder: 'card-1' }, { workRoot: ${JSON.stringify(workRoot)} })`,
        '  .then((b) => process.stdout.write(`\\n${b.toString()}`), (e) => process.stdout.write(`\\nERROR ${e.message}`));',
      ].join('\n');
      const out = execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
        cwd: repoRoot,
        env: { ...BASE_ENV, PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: '' },
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(fs.existsSync(marker)).toBe(false);
      const answer = JSON.parse(out.trim().split('\n').pop() as string);
      expect(answer.checkouts.map((c: { dir: string }) => c.dir)).toEqual(['repo']);
    },
    GIT_HEAVY_MS,
  );
});

describe('review R3 of #1611 (H2) — a checkout whose git facts could not be read makes the work-branch answer incomplete', () => {
  /** The node's git, with `rev-parse HEAD` failing (as a timeout or a lock would) in the card's checkout. */
  function failingHeadGit() {
    const real = gitRunnersOf(systemGit() as string, SYSTEM_PATH);
    const fails = (args: string[]) => args.includes('rev-parse') && args.includes('HEAD') && args.length <= 4;
    return {
      run: real.run,
      runBytes: real.runBytes,
      runDetailed: (dir: string, args: string[]) =>
        fails(args.filter((a) => !a.startsWith('--git-dir=') && !a.startsWith('--work-tree=')))
          ? Promise.resolve({ code: 128 })
          : real.runDetailed(dir, args),
    };
  }

  it(
    'a failed read: complete false (the main side then judges by what it last knew), nothing answered for it',
    async () => {
      const answer = decodeCheckoutsAnswer(
        await answerNodeRead({ kind: 'checkouts', folder: 'card-1' }, { workRoot, git: failingHeadGit() }),
      );
      expect(answer).toEqual({ checkouts: [], complete: false });
    },
    GIT_HEAVY_MS,
  );

  it(
    'a detached HEAD or a checkout with no remote is a fact, not a failure: still complete',
    async () => {
      git(repo, ['checkout', '-q', '--detach']);
      const plain = path.join(card, 'plain-repo');
      fs.mkdirSync(plain);
      git(plain, ['init', '-q', '-b', 'feat/local']);
      git(plain, ['commit', '-q', '--allow-empty', '-m', 'x']);
      const real = gitRunnersOf(systemGit() as string, SYSTEM_PATH);
      expect(
        decodeCheckoutsAnswer(await answerNodeRead({ kind: 'checkouts', folder: 'card-1' }, { workRoot, git: real })),
      ).toEqual({ checkouts: [], complete: true });
    },
    GIT_HEAVY_MS,
  );
});

describe('a file of the card folder (R9)', () => {
  it('its bytes, exactly', async () => {
    expect((await ask({ kind: 'file', folder: 'card-1', path: 'repo/a.txt', max: 1024 })).toString()).toBe(
      'one\nTWO\n',
    );
  });

  it('refuses a link anywhere on the way, a folder, a FIFO, a missing file, and one over the cap', async () => {
    fs.symlinkSync(path.join(workRoot, 'card-2', 'secret.txt'), path.join(card, 'secret-link'));
    fs.symlinkSync(path.join(workRoot, 'card-2'), path.join(card, 'dir-link'));
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(card, 'out'));
    execFileSync('mkfifo', [path.join(card, 'pipe')]);
    for (const p of ['secret-link', 'dir-link/secret.txt', 'out', 'repo', 'pipe', 'none.txt']) {
      await expect(ask({ kind: 'file', folder: 'card-1', path: p, max: 1024 }), p).rejects.toThrow(
        NodeReadRefusedError,
      );
    }
    await expect(ask({ kind: 'file', folder: 'card-1', path: 'repo/a.txt', max: 3 })).rejects.toThrow(/larger/);
  });

  it('refuses a hard link (a second name of a file elsewhere), and a card folder reached through a link', async () => {
    fs.linkSync(path.join(root, 'outside.txt'), path.join(card, 'hard.txt'));
    await expect(ask({ kind: 'file', folder: 'card-1', path: 'hard.txt', max: 1024 })).rejects.toThrow(
      /more than one name/,
    );
    fs.symlinkSync(path.join(workRoot, 'card-1'), path.join(workRoot, 'card-alias'));
    await expect(ask({ kind: 'file', folder: 'card-alias', path: 'repo/a.txt', max: 1024 })).rejects.toThrow(
      NodeReadRefusedError,
    );
  });
});

describe('git runs in no checkout outside the card folder (R9)', () => {
  it(
    'a checkout whose .git points at another card’s repository: not a work branch, not read, no commit found',
    async () => {
      const theirs = path.join(workRoot, 'card-2', 'repo');
      fs.mkdirSync(theirs);
      git(theirs, ['init', '-q', '-b', 'main']);
      fs.writeFileSync(path.join(theirs, 'x'), 'x');
      git(theirs, ['add', '-A']);
      git(theirs, ['commit', '-q', '-m', 'theirs']);
      git(theirs, ['checkout', '-q', '-b', 'feat/theirs']);
      git(theirs, ['remote', 'add', 'origin', 'https://github.com/other/theirs.git']);
      const borrowed = path.join(card, 'borrowed');
      fs.mkdirSync(borrowed);
      fs.writeFileSync(path.join(borrowed, '.git'), `gitdir: ${path.join(theirs, '.git')}\n`);
      const { checkouts } = decodeCheckoutsAnswer(await ask({ kind: 'checkouts', folder: 'card-1' }));
      expect(checkouts.map((c) => c.dir)).toEqual(['repo']);
      expect(
        decodeCheckoutReadAnswer(await ask({ kind: 'checkout-read', folder: 'card-1', dir: 'borrowed' })),
      ).toBeNull();
      const sha = git(theirs, ['rev-parse', 'HEAD']);
      expect(decodeContainsAnswer(await ask({ kind: 'contains', folder: 'card-1', dir: 'borrowed', sha }))).toBe(false);
    },
    GIT_HEAVY_MS,
  );
});

describe('the read server: answers paged over control, held only while read', () => {
  function server(options: { maxHeld?: number; holdMs?: number } = {}) {
    const sent: ControlFrame[] = [];
    const reads = createNodeReadServer({ workRoot, send: (frame) => sent.push(frame), ...options });
    const next = async () => {
      for (let i = 0; i < 200 && sent.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
      return sent.shift();
    };
    return { reads, next, sent };
  }
  const fileQuery = (p: string, max = 1 << 20) => JSON.stringify({ kind: 'file', folder: 'card-1', path: p, max });

  it('sends the first piece, then each next piece the main side asks for, then lets the answer go', async () => {
    const big = Buffer.alloc(MAX_NODE_READ_PIECE_BYTES + 10, 0x61);
    fs.writeFileSync(path.join(card, 'big.bin'), big);
    const { reads, next } = server();
    reads.take({ type: 'read', id: 7, query: fileQuery('big.bin') });
    const first = await next();
    expect(first).toMatchObject({ type: 'read-piece', id: 7, size: big.length, offset: 0 });
    const firstData = Buffer.from((first as { data: string }).data, 'base64');
    expect(firstData.length).toBe(MAX_NODE_READ_PIECE_BYTES);
    reads.take({ type: 'read-next', id: 7, offset: MAX_NODE_READ_PIECE_BYTES });
    const second = await next();
    expect(second).toMatchObject({ type: 'read-piece', id: 7, offset: MAX_NODE_READ_PIECE_BYTES });
    expect(Buffer.concat([firstData, Buffer.from((second as { data: string }).data, 'base64')])).toEqual(big);
    // Read to its end: nothing of it is held any more.
    expect(reads.held()).toBe(0);
    reads.take({ type: 'read-next', id: 7, offset: 0 });
    expect(await next()).toMatchObject({ type: 'read-failed', id: 7 });
  });

  it('a refusal is a read-failed with the reason; an off-shape query too', async () => {
    const { reads, next } = server();
    reads.take({ type: 'read', id: 1, query: fileQuery('../card-2/secret.txt') });
    expect(await next()).toMatchObject({ type: 'read-failed', id: 1 });
    reads.take({ type: 'read', id: 2, query: '{"kind":"run","folder":"card-1"}' });
    expect(await next()).toMatchObject({ type: 'read-failed', id: 2 });
  });

  it('holds a bounded number of answers; close lets every one go', async () => {
    const big = Buffer.alloc(MAX_NODE_READ_PIECE_BYTES * 2, 1);
    fs.writeFileSync(path.join(card, 'big.bin'), big);
    const { reads, next } = server({ maxHeld: 2 });
    for (const id of [1, 2, 3]) reads.take({ type: 'read', id, query: fileQuery('big.bin') });
    const answers = [await next(), await next(), await next()];
    expect(answers.filter((f) => f?.type === 'read-piece')).toHaveLength(2);
    expect(answers.filter((f) => f?.type === 'read-failed')).toHaveLength(1);
    expect(reads.held()).toBe(2);
    reads.close();
    expect(reads.held()).toBe(0);
  });

  it('an answer the main side stops reading goes after the hold time', async () => {
    fs.writeFileSync(path.join(card, 'big.bin'), Buffer.alloc(MAX_NODE_READ_PIECE_BYTES * 2, 1));
    const { reads, next } = server({ holdMs: 50 });
    reads.take({ type: 'read', id: 4, query: fileQuery('big.bin') });
    expect(await next()).toMatchObject({ type: 'read-piece' });
    expect(reads.held()).toBe(1);
    await new Promise((r) => setTimeout(r, 120));
    expect(reads.held()).toBe(0);
  });
});
