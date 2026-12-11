/**
 * RN-9 (#1540) × RN-7 (#1538) — a card that works in a chosen checkout has its reads answered from that checkout: a
 * query's `checkout {root, path}` is read only once it passes this node's own check (the one a spawn there passes —
 * `checkNodeCheckout`, injected here), and the checkout then stands where the card folder stood: its checkouts, its
 * changes, a file of it opened step by step from the checked folder held open (no link followed). No check, a failed check, or
 * a check of another folder: refused, nothing read.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ControlFrame } from '@soma/remote-node/control-frames';
import type { HeldFolder } from '@soma/remote-node/git-runner';
import {
  decodeCheckoutDirsAnswer,
  decodeCheckoutReadAnswer,
  decodeContainsAnswer,
  type NodeReadQuery,
} from '@soma/remote-node/node-reads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  answerNodeRead,
  createNodeReadServer,
  listHeldFolder,
  type NodeGit,
  NodeReadRefusedError,
  nodeGitIn,
  type ReadCheckoutCheck,
} from '../node-reads';

let root: string;
let workRoot: string;
let allowed: string;
let repo: string;
let head: string;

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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-reads-checkout-')));
  workRoot = path.join(root, 'soma-work');
  fs.mkdirSync(path.join(workRoot, 'card-1'), { recursive: true });
  allowed = path.join(root, 'src');
  repo = path.join(allowed, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['checkout', '-q', '-b', 'feat/checkout']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/owner/repo.git']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\nTWO\n');
  head = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside the allowed root');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A check that passes the checkout as it is (the node's real one is `checkNodeCheckout`, run by the agent). */
function passing(asked: Array<{ root: string; path: string }> = []): ReadCheckoutCheck {
  return async (checkout) => {
    asked.push({ root: checkout.root, path: checkout.path });
    const seen = fs.statSync(checkout.path);
    return { path: checkout.path, dev: seen.dev, ino: seen.ino };
  };
}

/** Review C2 — a decoy beside the allowed root: a git checkout `repo` of the same name, another branch, other bytes. */
function makeDecoy(): string {
  const decoy = path.join(root, 'decoy');
  const decoyRepo = path.join(decoy, 'repo');
  fs.mkdirSync(decoyRepo, { recursive: true });
  git(decoyRepo, ['init', '-q', '-b', 'decoy-branch']);
  fs.writeFileSync(path.join(decoyRepo, 'a.txt'), 'DECOY\n');
  git(decoyRepo, ['add', '-A']);
  git(decoyRepo, ['commit', '-q', '-m', 'decoy']);
  fs.mkdirSync(path.join(decoyRepo, 'decoy-child'));
  git(path.join(decoyRepo, 'decoy-child'), ['init', '-q', '-b', 'decoy-branch']);
  return decoy;
}

/** Review C2b — the swap undone: the link gone, the checked root back in its place. */
function restoreRoot(): void {
  fs.unlinkSync(allowed);
  fs.renameSync(path.join(root, 'src.checked'), allowed);
}

/** Review C2 — the allowed root swapped for a link to `decoy` (the checked folder kept, renamed aside). */
function swapRootFor(decoy: string): void {
  fs.renameSync(allowed, path.join(root, 'src.checked'));
  fs.symlinkSync(decoy, allowed);
}

const inCheckout = (query: NodeReadQuery): NodeReadQuery => ({ ...query, checkout: { root: allowed, path: repo } });

describe('RN-9 — a read of a card’s chosen checkout, on the node', () => {
  it('reads the checkout once it passed the node’s check: its checkouts, its changes, a commit, a file', async () => {
    const asked: Array<{ root: string; path: string }> = [];
    const ask = (query: NodeReadQuery) =>
      answerNodeRead(inCheckout(query), { workRoot, checkCheckout: passing(asked) });
    expect(decodeCheckoutDirsAnswer(await ask({ kind: 'checkout-dirs', folder: 'card-1' }))).toEqual({
      dirs: ['.'],
      complete: true,
    });
    const read = decodeCheckoutReadAnswer(await ask({ kind: 'checkout-read', folder: 'card-1', dir: '.' }));
    expect(read).toMatchObject({ repo: 'owner/repo', branch: 'feat/checkout', head });
    expect(read?.uncommitted.files).toEqual([expect.objectContaining({ path: 'a.txt', status: 'modified' })]);
    expect(decodeContainsAnswer(await ask({ kind: 'contains', folder: 'card-1', dir: '.', sha: head }))).toBe(true);
    expect((await ask({ kind: 'file', folder: 'card-1', path: 'a.txt', max: 1024 })).toString()).toBe('one\nTWO\n');
    // Every read checked the checkout first — the very root and path the query named.
    expect(asked).toEqual(Array(4).fill({ root: allowed, path: repo }));
  });

  it('refuses with no check, a failed check (a fixed reason) or a check of another folder — nothing read', async () => {
    const query = inCheckout({ kind: 'file', folder: 'card-1', path: 'a.txt', max: 1024 });
    const refusal = (check?: ReadCheckoutCheck) =>
      answerNodeRead(query, { workRoot, ...(check ? { checkCheckout: check } : {}) }).catch((error: Error) => error);
    const none = await refusal();
    expect(none).toBeInstanceOf(NodeReadRefusedError);
    expect((none as Error).message).toMatch(/does not read a chosen checkout/);
    const failed = await refusal(async () => ({ problem: 'the folder is not the top of its git checkout' }));
    expect(failed).toBeInstanceOf(NodeReadRefusedError);
    expect((failed as Error).message).toBe('checkout refused by the node’s check');
    const seen = fs.statSync(allowed);
    const other = await refusal(async () => ({ path: allowed, dev: seen.dev, ino: seen.ino }));
    expect(other).toBeInstanceOf(NodeReadRefusedError);
  });

  it('a file of the checkout is opened from the checked folder held open: a link on the way is not followed', async () => {
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(repo, 'leak.txt'));
    const read = await answerNodeRead(inCheckout({ kind: 'file', folder: 'card-1', path: 'leak.txt', max: 1024 }), {
      workRoot,
      checkCheckout: passing(),
    }).catch((error: Error) => error);
    expect(read).toBeInstanceOf(NodeReadRefusedError);
    expect(String((read as Error).message)).not.toContain('outside the allowed root');
  });

  it('review C2: the allowed root swapped for a link after the check — no read follows it (the file, every git read)', async () => {
    const seen = fs.statSync(repo);
    const decoy = makeDecoy();
    swapRootFor(decoy);
    // The node's check saw the checkout before the swap: its folder (device, inode) is what the read is bound to.
    const checked: ReadCheckoutCheck = async () => ({ path: repo, dev: seen.dev, ino: seen.ino });
    const queries: NodeReadQuery[] = [
      { kind: 'file', folder: 'card-1', path: 'a.txt', max: 1024 },
      { kind: 'checkout-dirs', folder: 'card-1' },
      { kind: 'checkout-read', folder: 'card-1', dir: '.' },
      { kind: 'checkouts', folder: 'card-1' },
      { kind: 'contains', folder: 'card-1', dir: '.', sha: head },
    ];
    for (const query of queries) {
      const read = await answerNodeRead(inCheckout(query), { workRoot, checkCheckout: checked }).catch(
        (error: Error) => error,
      );
      expect(read, query.kind).toBeInstanceOf(NodeReadRefusedError);
      expect(String((read as Error).message)).not.toMatch(/DECOY|decoy-branch/);
    }
  });

  it('review C2b: the allowed root swapped and put back while git runs — git ran in the checked folder, the decoy never read', async () => {
    const decoy = makeDecoy();
    const real = (held: HeldFolder) => nodeGitIn(held) as NodeGit;
    let swaps = 0;
    /** Around its first run: the root swapped for the decoy, then put back before the next check. */
    const swapAround =
      <R>(run: (dir: string, args: string[]) => Promise<R>) =>
      async (dir: string, args: string[]) => {
        if (swaps > 0) return run(dir, args);
        swaps += 1;
        swapRootFor(decoy);
        try {
          return await run(dir, args);
        } finally {
          restoreRoot();
        }
      };
    const gitIn = (held: HeldFolder): NodeGit => {
      const git = real(held);
      return {
        run: swapAround(git.run),
        runBytes: swapAround(git.runBytes),
        ...(git.runDetailed ? { runDetailed: swapAround(git.runDetailed) } : {}),
      };
    };
    for (const query of [
      { kind: 'checkout-read', folder: 'card-1', dir: '.' },
      { kind: 'checkouts', folder: 'card-1' },
      { kind: 'contains', folder: 'card-1', dir: '.', sha: head },
    ] satisfies NodeReadQuery[]) {
      swaps = 0;
      const read = await answerNodeRead(inCheckout(query), { workRoot, checkCheckout: passing(), gitIn }).catch(
        (error: Error) => error,
      );
      expect(swaps, query.kind).toBe(1);
      // Refused (git said where it really stood, outside the checkout), or the checked folder's own facts.
      if (!(read instanceof NodeReadRefusedError)) {
        expect(read.toString()).not.toMatch(/DECOY|decoy-branch|decoy-child/);
      }
    }
  });

  it('review C2b: the checkout’s folders are listed through the folder held open — a root swapped meanwhile lists the checked one', async () => {
    const decoy = makeDecoy();
    let swapped = false;
    // Swapped once the folder is held (the listing runs then), put back at git's first run.
    const gitIn = (held: HeldFolder): NodeGit => {
      swapRootFor(decoy);
      swapped = true;
      const git = nodeGitIn(held) as NodeGit;
      const back =
        <R>(run: (dir: string, args: string[]) => Promise<R>) =>
        async (dir: string, args: string[]) => {
          if (swapped) restoreRoot();
          swapped = false;
          return run(dir, args);
        };
      return {
        run: back(git.run),
        runBytes: back(git.runBytes),
        ...(git.runDetailed ? { runDetailed: back(git.runDetailed) } : {}),
      };
    };
    const read = await answerNodeRead(inCheckout({ kind: 'checkout-dirs', folder: 'card-1' }), {
      workRoot,
      checkCheckout: passing(),
      gitIn,
    }).catch((error: Error) => error);
    if (swapped) restoreRoot();
    // Refused (the folder was seen moved before git ran), or the checked folder's own listing — never the decoy's.
    if (!(read instanceof NodeReadRefusedError)) {
      expect(decodeCheckoutDirsAnswer(read as Buffer)).toEqual({ dirs: ['.'], complete: true });
    }
    // Listed directly (the held folder): itself a checkout, no child one; the decoy's child is not there.
    const fd = fs.openSync(repo, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      swapRootFor(decoy);
      expect(await listHeldFolder({ fd, perl: '/usr/bin/perl' })).toEqual({
        checkout: true,
        checkouts: [],
        complete: true,
      });
      restoreRoot();
      fs.mkdirSync(path.join(repo, 'nested', '.git'), { recursive: true });
      // A wrapped clone's own git files (a `.git` file naming the folder itself) are no checkout.
      fs.mkdirSync(path.join(repo, 'wrapped'));
      fs.writeFileSync(path.join(repo, 'wrapped', '.git'), 'gitdir: .\n');
      expect(await listHeldFolder({ fd, perl: '/usr/bin/perl' })).toEqual({
        checkout: true,
        checkouts: ['nested'],
        complete: true,
      });
    } finally {
      fs.closeSync(fd);
    }
  });

  it('review C2c: a child folder swapped for a link between the listing and its `.git` look — the link is not followed', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, '.git'), { recursive: true });
    const plain = path.join(repo, 'plain');
    fs.mkdirSync(plain);
    const fd = fs.openSync(repo, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const listed = await listHeldFolder(
        { fd, perl: '/usr/bin/perl' },
        {
          listed: () => {
            fs.renameSync(plain, path.join(root, 'plain.moved'));
            fs.symlinkSync(elsewhere, plain);
          },
        },
      );
      expect(fs.lstatSync(plain).isSymbolicLink()).toBe(true);
      // `plain` was no checkout when listed; the link put in its place (to a folder with a `.git`) is not looked into —
      // a child changed since the listing is a fact not read.
      expect(listed).toEqual({ checkout: true, checkouts: [], complete: false });
    } finally {
      fs.closeSync(fd);
    }
  });

  it('review C3: a failed check sends a fixed reason — git’s diagnostic (a config key with URL userinfo) only in the node’s log', async () => {
    const problem =
      'git’s credential.https://someone:s3cr3t-token@example.com.helper runs a program from /tmp/x, where a turn writes';
    const sent: ControlFrame[] = [];
    const logged: string[] = [];
    const server = createNodeReadServer({
      workRoot,
      checkCheckout: async () => ({ problem }),
      send: (f) => sent.push(f),
      log: (line) => logged.push(line),
    });
    server.take({ type: 'read', id: 7, query: JSON.stringify(inCheckout({ kind: 'checkouts', folder: 'card-1' })) });
    for (let i = 0; i < 200 && sent.length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    server.close();
    expect(sent).toEqual([{ type: 'read-failed', id: 7, reason: 'checkout refused by the node’s check' }]);
    expect(JSON.stringify(sent)).not.toMatch(/s3cr3t|someone|credential|example\.com/);
    // The node keeps the reason in its own log.
    expect(logged.some((line) => line.includes(problem))).toBe(true);
  });

  it('the read server hands the node’s check to every read (a server with none reads no checkout)', async () => {
    const sent: ControlFrame[] = [];
    const query = JSON.stringify(inCheckout({ kind: 'file', folder: 'card-1', path: 'a.txt', max: 1024 }));
    const server = createNodeReadServer({ workRoot, checkCheckout: passing(), send: (f) => sent.push(f) });
    server.take({ type: 'read', id: 1, query });
    const without = createNodeReadServer({ workRoot, send: (f) => sent.push(f) });
    without.take({ type: 'read', id: 2, query });
    for (let i = 0; i < 200 && sent.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    server.close();
    without.close();
    const piece = sent.find((f) => f.type === 'read-piece' && f.id === 1);
    expect(piece && piece.type === 'read-piece' ? Buffer.from(piece.data, 'base64').toString() : piece).toBe(
      'one\nTWO\n',
    );
    expect(sent.find((f) => f.type === 'read-failed' && f.id === 2)).toBeDefined();
  });
});
